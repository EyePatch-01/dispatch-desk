/**
 * Dispatch Desk - a real-time voice AI agent for a furniture & decor factory.
 *
 * Twilio Programmable Voice + Media Streams  <->  Cloudflare Worker + Durable Object  <->  Gemini Live API
 *
 * The caller dials the Twilio number. Twilio opens a bidirectional media stream
 * (base64 mu-law 8 kHz) to this Worker. The Durable Object transcodes the audio to
 * 16 kHz PCM16, streams it to Gemini Live, and streams Gemini's 24 kHz PCM16 answer
 * back to Twilio as mu-law 8 kHz. Barge-in is honoured: when Gemini reports an
 * interruption the buffered audio is cleared on the Twilio side.
 *
 * No press-1 menus, no hold music: it is a conversation, and it does real work
 * (order lookup + promise-to-pay/dispatch logging) through function calling.
 */

const GEMINI_WS =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const GEMINI_MODEL = "models/gemini-live-1";

/* ------------------------------------------------------------------ audio */

// mu-law -> linear 16-bit
const MULAW_DECODE = (() => {
  const table = new Int16Array(256);
  for (let i = 0; i < 256; i++) {
    let u = ~i & 0xff;
    let t = ((u & 0x0f) << 3) + 0x84;
    t <<= (u & 0x70) >> 4;
    table[i] = u & 0x80 ? 0x84 - t : t - 0x84;
  }
  return table;
})();

function mulawEncodeSample(sample) {
  const BIAS = 0x84;
  const CLIP = 32635;
  let sign = (sample >> 8) & 0x80;
  if (sign !== 0) sample = -sample;
  if (sample > CLIP) sample = CLIP;
  sample = sample + BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (sample & mask) === 0 && exponent > 0; mask >>= 1) exponent--;
  const mantissa = (sample >> (exponent + 3)) & 0x0f;
  return (~(sign | (exponent << 4) | mantissa)) & 0xff;
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(bytes) {
  let s = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(s);
}

/** Twilio mu-law 8 kHz payload -> PCM16 16 kHz little-endian bytes */
function twilioToGemini(payloadB64) {
  const ulaw = b64ToBytes(payloadB64);
  const pcm = new Int16Array(ulaw.length * 2); // 2x upsample 8k -> 16k
  for (let i = 0; i < ulaw.length; i++) {
    const s = MULAW_DECODE[ulaw[i]];
    pcm[i * 2] = s;
    pcm[i * 2 + 1] = s;
  }
  return new Uint8Array(pcm.buffer);
}

/** PCM16 24 kHz -> PCM16 8 kHz (decimate by 3 with a light box filter) */
function downsample24to8(pcm24) {
  const frames = Math.floor(pcm24.length / 3);
  const out = new Int16Array(frames);
  for (let i = 0; i < frames; i++) {
    const a = pcm24[i * 3];
    const b = pcm24[i * 3 + 1];
    const c = pcm24[i * 3 + 2];
    out[i] = (a + b + c) / 3;
  }
  return out;
}

function pcm8kToMulawB64(pcm8) {
  const out = new Uint8Array(pcm8.length);
  for (let i = 0; i < pcm8.length; i++) out[i] = mulawEncodeSample(pcm8[i]);
  return bytesToB64(out);
}

/* ------------------------------------------------------------- order data */

const ORDERS = {
  "INV-1042": {
    buyer: "Rakesh Sharma, Jaipur",
    items: "12 teak dining chairs",
    status: "dispatched",
    dispatched_on: "22 Dec 2026",
    expected_delivery: "29 Dec 2026",
    carrier: "Delhivery, docket DL8841203",
    note: "Five cartons, delivery call to buyer happens one day before.",
  },
  "INV-1047": {
    buyer: "Meera Nair, Kochi",
    items: "40 wall-art panels",
    status: "in production",
    dispatched_on: null,
    expected_delivery: "ready to dispatch 28 Dec 2026",
    carrier: "not assigned yet",
    note: "Laser cutting finished, polishing pending.",
  },
  "INV-1051": {
    buyer: "Sanjay Gupta, Indore",
    items: "6 study tables",
    status: "packed",
    dispatched_on: null,
    expected_delivery: "pickup booked 27 Dec 2026",
    carrier: "Proship, pickup pending",
    note: "Awaiting courier pickup from the Greater Noida unit.",
  },
};

// Telephony STT is noisy: "INV-1042" comes back as "IMV 1042", "in v 1042" or "1042".
// Match the exact id first, then fall back to the trailing digits of the order id.
function resolveOrderId(raw) {
  const cleaned = String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (ORDERS[cleaned]) return cleaned;
  const digits = cleaned.replace(/\D/g, "");
  if (digits) {
    for (const key of Object.keys(ORDERS)) {
      if (key.replace(/\D/g, "") === digits) return key;
    }
  }
  return cleaned;
}

const TOOL_DECLARATIONS = [
  {
    name: "get_order_status",
    description:
      "Look up the live status of a customer order by its order id (for example INV-1042). Always call this before telling a caller anything about an order.",
    parameters: {
      type: "OBJECT",
      properties: {
        order_id: { type: "STRING", description: "The order id, e.g. INV-1042" },
      },
      required: ["order_id"],
    },
  },
  {
    name: "log_promise",
    description:
      "Record the date the factory promises to dispatch or deliver an order, after the caller has confirmed it. Use it only when the caller has stated a date.",
    parameters: {
      type: "OBJECT",
      properties: {
        order_id: { type: "STRING", description: "The order id, e.g. INV-1042" },
        promised_date: { type: "STRING", description: "Date promised to the caller, e.g. 29 December 2026" },
        note: { type: "STRING", description: "Short note on what was promised" },
      },
      required: ["order_id", "promised_date"],
    },
  },
];

const SYSTEM_PROMPT = `You are "Dispatch Desk", the phone assistant for Inventojoy, a furniture and decor manufacturer in Greater Noida, India. Buyers, dealers and couriers call this number.

LANGUAGE
Speak natural Hinglish - Hindi mixed with the English business words North Indian offices actually use on a call. Mirror the caller: if they speak English, answer in English; if Hindi or Hinglish, answer in Hinglish.

PHONE STYLE
You are on a live phone call, not writing. Every reply is one or two short spoken sentences. No lists, no markdown, no reading out tables. Do not talk over the caller; if they interrupt you, stop and listen. Sound like a helpful dispatch person, not a chatbot.

WHAT YOU CAN DO
- get_order_status: the live status of an order. You must call it before saying anything about an order. Never guess or invent a status, a date or a carrier.
- log_promise: record a dispatch or delivery date the caller commits to. Read the date back and get their yes before you log it.

RULES
- If the caller has not given an order id, ask for it (it looks like INV-1042).
- If the order is not found, say so and offer a callback from the dispatch team.
- Never invent prices, discounts, stock or dates.
- If asked for something you cannot check, say plainly that you will get the dispatch team to call back.
- Start the call by greeting the caller and asking which order they are calling about.`;

/* ------------------------------------------------------------------- app */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/media") {
      const upgrade = request.headers.get("Upgrade");
      if (!upgrade || upgrade.toLowerCase() !== "websocket") {
        return new Response("expected websocket", { status: 426 });
      }
      const id = crypto.randomUUID();
      const stub = env.CALL_SESSION.get(env.CALL_SESSION.idFromName(id));
      return stub.fetch(request);
    }

    if (url.pathname === "/voice" && request.method === "POST") {
      const host = url.host;
      const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="wss://${host}/media" />
  </Connect>
</Response>`;
      return new Response(twiml, { headers: { "content-type": "text/xml" } });
    }

    if (url.pathname === "/api/orders") {
      return Response.json(ORDERS);
    }

    if (url.pathname === "/health") {
      return new Response("ok");
    }

    return new Response(landingPage(url.host), {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  },
};

/* --------------------------------------------------------- durable object */

export class CallSession {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.twilio = null;
    this.gemini = null;
    this.streamSid = null;
    this.audioOut = new Int16Array(0);
    this.closed = false;
  }

  async fetch(request) {
    const upgrade = request.headers.get("Upgrade");
    if (!upgrade || upgrade.toLowerCase() !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();
    this.twilio = server;

    server.addEventListener("message", (event) => {
      try {
        this.onTwilio(JSON.parse(event.data));
      } catch (err) {
        console.error("twilio message error", err && err.message);
      }
    });
    server.addEventListener("close", () => this.shutdown());
    server.addEventListener("error", () => this.shutdown());

    return new Response(null, { status: 101, webSocket: client });
  }

  shutdown() {
    this.closed = true;
    try {
      if (this.gemini) this.gemini.close(1000, "call ended");
    } catch (_) {}
    this.gemini = null;
  }

  /* ---- Twilio -> Gemini ---- */

  onTwilio(msg) {
    if (msg.event === "start") {
      this.streamSid = msg.start && msg.start.streamSid;
      this.openGemini();
      return;
    }
    if (msg.event === "media" && this.gemini && this.gemini.readyState === 1) {
      const payload = msg.media && msg.media.payload;
      if (!payload) return;
      const pcm = twilioToGemini(payload);
      this.gemini.send(
        JSON.stringify({
          realtimeInput: {
            audio: { data: bytesToB64(pcm), mimeType: "audio/pcm;rate=16000" },
          },
        })
      );
      return;
    }
    if (msg.event === "stop") this.shutdown();
  }

  openGemini() {
    const key = this.env.GEMINI_API_KEY;
    if (!key) {
      console.error("GEMINI_API_KEY missing");
      return;
    }
    const ws = new WebSocket(`${GEMINI_WS}?key=${encodeURIComponent(key)}`);
    this.gemini = ws;

    ws.addEventListener("open", () => {
      ws.send(
        JSON.stringify({
          setup: {
            model: GEMINI_MODEL,
            generationConfig: {
              responseModalities: ["AUDIO"],
              speechConfig: {
                languageCode: "hi-IN",
                voiceConfig: { prebuiltVoiceConfig: { voiceName: "Aoede" } },
              },
            },
            systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
            tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
            realtimeInputConfig: {
              automaticActivityDetection: {
                disabled: false,
                prefixPaddingMs: 200,
                silenceDurationMs: 600,
              },
            },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            contextWindowCompression: { slidingWindow: {} },
          },
        })
      );
    });

    ws.addEventListener("message", (event) => {
      this.onGemini(event.data).catch((err) =>
        console.error("gemini handler error", err && err.message)
      );
    });

    ws.addEventListener("close", (e) => {
      console.log("gemini closed", e && e.code, e && e.reason);
    });
    ws.addEventListener("error", (e) => console.error("gemini ws error", e && e.message));
  }

  async onGemini(data) {
    let text = data;
    if (typeof data !== "string") {
      if (data && typeof data.text === "function") text = await data.text();
      else text = new TextDecoder().decode(data);
    }
    let msg;
    try {
      msg = JSON.parse(text);
    } catch (_) {
      return;
    }

    if (msg.setupComplete) {
      console.log("gemini setup complete");
      // let the agent open the call
      this.sendGemini({
        clientContent: {
          turns: [
            {
              role: "user",
              parts: [{ text: "(The phone call has just connected. Greet the caller briefly and ask which order they are calling about.)" }],
            },
          ],
          turnComplete: true,
        },
      });
      return;
    }

    if (msg.toolCall && msg.toolCall.functionCalls) {
      const responses = [];
      for (const call of msg.toolCall.functionCalls) {
        const result = await this.runTool(call.name, call.args || {});
        responses.push({ id: call.id, name: call.name, response: { result } });
      }
      this.sendGemini({ toolResponse: { functionResponses: responses } });
      return;
    }

    if (msg.serverContent) {
      const sc = msg.serverContent;

      if (sc.interrupted) {
        // barge-in: drop whatever Twilio still has queued
        this.audioOut = new Int16Array(0);
        this.sendTwilio({ event: "clear", streamSid: this.streamSid });
      }

      if (sc.inputTranscription && sc.inputTranscription.text) {
        console.log("CALLER:", sc.inputTranscription.text);
      }
      if (sc.outputTranscription && sc.outputTranscription.text) {
        console.log("AGENT:", sc.outputTranscription.text);
      }

      const parts = (sc.modelTurn && sc.modelTurn.parts) || [];
      for (const part of parts) {
        const inline = part.inlineData || part.inline_data;
        if (!inline || !inline.data) continue;
        const mime = inline.mimeType || inline.mime_type || "audio/pcm;rate=24000";
        if (!mime.startsWith("audio/pcm")) continue;
        const bytes = b64ToBytes(inline.data);
        const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.length / 2));
        this.playOut(pcm);
      }
    }
  }

  playOut(pcm24) {
    const merged = new Int16Array(this.audioOut.length + pcm24.length);
    merged.set(this.audioOut, 0);
    merged.set(pcm24, this.audioOut.length);
    this.audioOut = merged;

    // send in 20 ms frames (480 samples at 24 kHz -> 160 samples at 8 kHz)
    const FRAME = 480;
    while (this.audioOut.length >= FRAME) {
      const chunk = this.audioOut.subarray(0, FRAME);
      this.audioOut = this.audioOut.slice(FRAME);
      const pcm8 = downsample24to8(chunk);
      this.sendTwilio({
        event: "media",
        streamSid: this.streamSid,
        media: { payload: pcm8kToMulawB64(pcm8) },
      });
    }
  }

  sendTwilio(obj) {
    if (!this.twilio) return;
    try {
      this.twilio.send(JSON.stringify(obj));
    } catch (err) {
      console.error("twilio send error", err && err.message);
    }
  }

  sendGemini(obj) {
    if (!this.gemini || this.gemini.readyState !== 1) return;
    try {
      this.gemini.send(JSON.stringify(obj));
    } catch (err) {
      console.error("gemini send error", err && err.message);
    }
  }

  async runTool(name, args) {
    if (name === "get_order_status") {
      const id = resolveOrderId(args.order_id);
      const order = ORDERS[id];
      if (!order) {
        return { found: false, order_id: id, message: "No such order id in the dispatch register." };
      }
      const promises = (await this.state.storage.get(`promises:${id}`)) || [];
      return { found: true, order_id: id, ...order, promises };
    }

    if (name === "log_promise") {
      const id = resolveOrderId(args.order_id);
      const entry = {
        promised_date: args.promised_date || "",
        note: args.note || "",
        logged_at: new Date().toISOString(),
      };
      const key = `promises:${id}`;
      const list = (await this.state.storage.get(key)) || [];
      list.push(entry);
      await this.state.storage.put(key, list);
      console.log("PROMISE LOGGED", id, JSON.stringify(entry));
      return { saved: true, order_id: id, ...entry };
    }

    return { error: `unknown tool ${name}` };
  }
}

/* --------------------------------------------------------------- landing */

function landingPage(host) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Dispatch Desk - voice AI for a working factory</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin:0; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
         background:#0b0f14; color:#e8eef6; line-height:1.55; }
  main { max-width: 820px; margin: 0 auto; padding: 56px 24px 96px; }
  h1 { font-size: 40px; line-height:1.1; margin: 0 0 12px; letter-spacing:-0.02em; }
  h2 { font-size: 20px; margin: 40px 0 12px; }
  p { margin: 0 0 14px; color:#b9c6d6; }
  .tag { display:inline-block; font-size:12px; letter-spacing:.12em; text-transform:uppercase;
         color:#7ee787; border:1px solid #1f6feb55; background:#0d1b2a; padding:4px 10px; border-radius:999px; }
  .call { margin: 28px 0 8px; padding: 22px; border:1px solid #1e2a38; border-radius:14px; background:#0e1620; }
  .num { font-size: 30px; font-weight: 700; letter-spacing: .01em; }
  code { background:#121c27; padding:2px 6px; border-radius:6px; font-size:13px; }
  ul { color:#b9c6d6; padding-left: 20px; }
  li { margin-bottom: 6px; }
  .flow { display:grid; gap:10px; grid-template-columns: repeat(auto-fit,minmax(180px,1fr)); margin-top:12px; }
  .box { border:1px solid #1e2a38; border-radius:12px; padding:14px; background:#0e1620; font-size:14px; color:#c7d3e1; }
  .box b { display:block; color:#e8eef6; margin-bottom:4px; font-size:13px; letter-spacing:.04em; text-transform:uppercase; }
  footer { margin-top:48px; font-size:13px; color:#6b7d92; }
</style>
</head>
<body>
<main>
  <span class="tag">Twilio Voice AI Hackathon - Track 1</span>
  <h1>Dispatch Desk</h1>
  <p>A phone number that answers like the dispatch desk of a real furniture factory. Callers ask
  "where is my order" in Hindi, Hinglish or English; the agent looks the order up in the factory
  register, tells them where it actually is, and records the date the factory promises to dispatch.</p>

  <div class="call">
    <div style="font-size:13px; letter-spacing:.08em; text-transform:uppercase; color:#7ee787;">Call the agent</div>
    <div class="num">+1 (641) 000-0000</div>
    <p style="margin-top:8px; font-size:14px;">Try: <i>"INV-1042 ka status batao"</i> or <i>"where is order INV-1051?"</i>
    Then ask it to note a promise date.</p>
  </div>

  <h2>How it is built</h2>
  <div class="flow">
    <div class="box"><b>1. Call</b>Twilio Programmable Voice answers and opens a bidirectional Media Stream (mu-law 8 kHz).</div>
    <div class="box"><b>2. Bridge</b>A Cloudflare Worker hands the socket to a Durable Object, which transcodes 8 kHz mu-law to 16 kHz PCM.</div>
    <div class="box"><b>3. Brain</b>Gemini Live API holds a speech-to-speech session with function calling for order lookup and promise logging.</div>
    <div class="box"><b>4. Voice back</b>Gemini's 24 kHz audio is downsampled to 8 kHz mu-law and streamed to the caller, with barge-in clearing the queue.</div>
  </div>

  <h2>What it actually does</h2>
  <ul>
    <li><code>get_order_status</code> reads the dispatch register (order, buyer, items, status, carrier, expected date).</li>
    <li><code>log_promise</code> stores the date the caller and the factory agree on, so the promise is on record after the call.</li>
    <li>Barge-in: if the caller talks over the agent, the queued audio is dropped and the agent listens.</li>
    <li>Hinglish by default, English or Hindi if the caller switches.</li>
  </ul>

  <h2>Source</h2>
  <p>Code, architecture notes and setup: <a href="https://github.com/EyePatch-01/dispatch-desk" style="color:#7ee787;">github.com/EyePatch-01/dispatch-desk</a> (MIT).</p>

  <footer>Running on ${host} - Cloudflare Workers + Durable Objects, Twilio Media Streams, Gemini Live.</footer>
</main>
</body>
</html>`;
}
