// Simulates a Twilio Media Streams caller against the deployed Worker.
const url = "wss://dispatch-desk-voice-agent.reachashray.workers.dev/media";
const ws = new WebSocket(url);
let audioBytes = 0;
let frames = 0;
const t0 = Date.now();

ws.addEventListener("open", () => {
  console.log("open");
  ws.send(JSON.stringify({ event: "connected", protocol: "Call", version: "1.0.0" }));
  ws.send(JSON.stringify({
    event: "start",
    start: { streamSid: "MZsim", callSid: "CAsim", tracks: ["inbound"],
      mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } }
  }));
  // 3 seconds of silence as 20ms mu-law frames (0xff = silence)
  let n = 0;
  const iv = setInterval(() => {
    ws.send(JSON.stringify({ event: "media", media: { track: "inbound", chunk: String(n),
      timestamp: String(n * 20), payload: Buffer.alloc(160, 0xff).toString("base64") } }));
    n++;
    if (n > 150) clearInterval(iv);
  }, 20);
});

ws.addEventListener("message", (ev) => {
  let msg;
  try { msg = JSON.parse(ev.data); } catch { return; }
  if (msg.event === "media") {
    frames++;
    audioBytes += Buffer.from(msg.media.payload, "base64").length;
    if (frames === 1) console.log("first audio frame after", Date.now() - t0, "ms");
  } else if (msg.event === "clear") {
    console.log("clear (barge-in) at", Date.now() - t0, "ms");
  } else {
    console.log("event:", msg.event);
  }
});

ws.addEventListener("error", (e) => console.log("error", e.message || e));
ws.addEventListener("close", (e) => console.log("close", e.code, e.reason));

setTimeout(() => {
  console.log(`RESULT frames=${frames} audioBytes=${audioBytes} seconds=${audioBytes/8000}`);
  ws.close();
  process.exit(0);
}, 20000);
