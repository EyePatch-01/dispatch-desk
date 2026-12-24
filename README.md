# Dispatch Desk

A phone number that answers like the dispatch desk of a real furniture and decor
factory. Callers ask "where is my order" in Hindi, Hinglish or English. The agent
looks the order up in the factory register, tells them where it actually is, and
records the date the factory promises to dispatch.

Built for the **Twilio Voice AI Hackathon** (Track 1: The Voice AI Agent).

- Live demo number: see the deployed landing page
- Stack: Twilio Programmable Voice + Media Streams, Cloudflare Workers + Durable
  Objects, Gemini Live API (speech to speech, function calling)

## Why Media Streams

The hackathon allows Conversation Relay, Agent Connect, Media Streams or Elastic
SIP Trunking. This build uses **Media Streams**: Twilio hands us the raw call
audio, so the speech-to-speech model runs on our own backend and the agent can
be swapped or self-hosted without changing the phone number.

## Call flow

```
caller ──PSTN──▶ Twilio number
                   │  POST /voice  →  TwiML <Connect><Stream url="wss://…/media"/>
                   ▼
             WebSocket (mu-law, 8 kHz, base64 frames)
                   ▼
        Cloudflare Worker  ──▶  Durable Object  (one per call)
                   │                  │
                   │                  ├─ mu-law → PCM16 16 kHz  ──▶ Gemini Live (BidiGenerateContent)
                   │                  │                              speech-to-speech, VAD, barge-in
                   │                  └─ PCM16 24 kHz → mu-law 8 kHz ◀── model audio
                   ▼
             back to the caller in 20 ms frames
```

- **Barge-in**: when Gemini reports `interrupted`, the Durable Object sends a
  Twilio `clear` event so the queued audio is dropped and the agent listens.
- **Function calling**: `get_order_status` reads the dispatch register,
  `log_promise` stores the agreed dispatch date in Durable Object storage, so the
  promise survives the call.
- **Language**: the agent mirrors the caller — Hinglish by default, English or
  Hindi on request.

## Files

| Path | What it is |
| --- | --- |
| `src/index.js` | Worker entry, TwiML, WebSocket bridge, Durable Object, audio codecs, tools |
| `wrangler.jsonc` | Worker + Durable Object binding and migration |
| `test/sim.mjs` | Simulates a Twilio media stream so the pipeline can be tested without a phone call |

## Deploy

```bash
npm install
npx wrangler deploy
npx wrangler secret put GEMINI_API_KEY   # Google AI Studio key
```

Then point the Twilio number's **A call comes in** webhook at
`https://<worker-host>/voice` (HTTP POST). Twilio opens the media stream to
`wss://<worker-host>/media` itself.

## Test without a phone

```bash
node test/sim.mjs
```

It opens the same WebSocket Twilio opens, sends a `start` event and three seconds
of silence, and prints how much audio comes back. A working deploy answers with
the agent's opening line within about a second.

## Notes and limits

- One Durable Object per call, keyed by a random id, so calls never share state.
- The order register is a small in-code dataset for the demo; swap `ORDERS` for a
  real database (D1, KV, or the factory ERP) and the rest of the pipeline is
  unchanged.
- Gemini Live sessions are bounded; `contextWindowCompression` is enabled so a
  long call is not cut off.
- Twilio request signature validation is not enabled in the demo; enable it with
  the account auth token before exposing the number publicly.

MIT licensed — see [LICENSE](LICENSE).
