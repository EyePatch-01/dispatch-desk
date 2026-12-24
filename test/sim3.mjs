import fs from "node:fs";
const url = "wss://dispatch-desk-voice-agent.reachashray.workers.dev/media";
const audio = fs.readFileSync("/tmp/q2.ulaw");
const ws = new WebSocket(url);
let frames = 0, bytes = 0;
const t0 = Date.now();
ws.addEventListener("open", () => {
  ws.send(JSON.stringify({ event: "start", start: { streamSid: "MZsim2", callSid: "CAsim2",
    tracks: ["inbound"], mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } } }));
  const queue = [];
  for (let i = 0; i < 50; i++) queue.push(Buffer.alloc(160, 0xff));
  for (let i = 0; i + 160 <= audio.length; i += 160) queue.push(audio.subarray(i, i + 160));
  for (let i = 0; i < 300; i++) queue.push(Buffer.alloc(160, 0xff));
  let n = 0;
  const iv = setInterval(() => {
    const f = queue[n];
    if (!f) { clearInterval(iv); return; }
    ws.send(JSON.stringify({ event: "media", media: { track: "inbound", chunk: String(n), timestamp: String(n * 20), payload: f.toString("base64") } }));
    n++;
  }, 20);
});
ws.addEventListener("message", (ev) => {
  let m; try { m = JSON.parse(ev.data); } catch { return; }
  if (m.event === "media") { frames++; bytes += Buffer.from(m.media.payload, "base64").length; }
  else if (m.event === "clear") console.log("CLEAR at", Date.now() - t0);
});
ws.addEventListener("close", (e) => console.log("close", e.code));
setTimeout(() => { console.log("RESULT frames=" + frames + " seconds=" + (bytes/8000).toFixed(1)); ws.close(); process.exit(0); }, 22000);
