import fs from "node:fs";

const url = "wss://dispatch-desk-voice-agent.reachashray.workers.dev/media";
const clip = (n) => fs.readFileSync("/tmp/demo/" + n + ".ulaw");
const q1 = clip("q1");
const q2 = clip("q2");
const q3 = clip("q3");

const ws = new WebSocket(url);
const t0 = Date.now();
const agent = [];
const marks = [];

function frames160(buf) {
  const out = [];
  for (let i = 0; i + 160 <= buf.length; i += 160) out.push(buf.subarray(i, i + 160));
  return out;
}

function silence(count) {
  const out = [];
  for (let i = 0; i < count; i++) out.push(Buffer.alloc(160, 0xff));
  return out;
}

ws.addEventListener("open", () => {
  ws.send(JSON.stringify({
    event: "start",
    start: {
      streamSid: "MZdemo",
      callSid: "CAdemo",
      tracks: ["inbound"],
      mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 },
    },
  }));

  const queue = [];
  const push = (frames, name) => {
    if (name) marks.push({ at_ms: queue.length * 20, name });
    for (const f of frames) queue.push(f);
  };

  push(silence(300));
  push(frames160(q1), "q1");
  push(silence(700));
  push(frames160(q2), "q2");
  push(silence(700));
  push(frames160(q3), "q3");
  push(silence(500));

  let n = 0;
  const iv = setInterval(() => {
    const f = queue[n];
    if (!f) { clearInterval(iv); return; }
    ws.send(JSON.stringify({
      event: "media",
      media: { track: "inbound", chunk: String(n), timestamp: String(n * 20), payload: f.toString("base64") },
    }));
    n++;
  }, 20);
});

ws.addEventListener("message", (ev) => {
  let m;
  try { m = JSON.parse(ev.data); } catch { return; }
  if (m.event === "media") agent.push({ t: Date.now() - t0, b64: m.media.payload });
  else if (m.event === "clear") console.log("CLEAR", Date.now() - t0);
});

setTimeout(() => {
  fs.writeFileSync("/tmp/demo/capture.json", JSON.stringify({ agent, marks }));
  console.log("agent frames", agent.length, "marks", JSON.stringify(marks));
  ws.close();
  process.exit(0);
}, 60000);
