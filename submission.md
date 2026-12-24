# Devpost submission draft - Dispatch Desk

## Inspiration
A furniture and decor factory in Greater Noida takes calls all day from buyers asking the same
thing: "where is my order?" The answer lives in a dispatch register, and whoever picks up the
phone has to leave the shop floor to look it up. We wanted a phone number that answers like the
dispatch desk itself - in the language the caller actually speaks.

## What it does
Dispatch Desk is an inbound voice AI agent for a working factory. A buyer, dealer or courier
calls the number and asks, in Hindi, Hinglish or English, where their order is. The agent looks
the order up in the dispatch register and answers with the real status, the carrier and docket
number, and the expected delivery date. If the caller and the factory agree a dispatch date, the
agent records that promise against the order, so it survives the call.

- `get_order_status` reads the register: buyer, items, status, dispatch date, carrier, expected date.
- `log_promise` writes the agreed date and a note into durable storage.
- Barge-in: if the caller talks over the agent, the queued audio is dropped and it listens.
- The agent mirrors the caller's language instead of forcing English.

## How we built it
Twilio Programmable Voice answers the call and opens a bidirectional **Media Streams** session
(mu-law, 8 kHz, base64 frames) to a Cloudflare Worker. The Worker hands the socket to a Durable
Object, one per call, which:

1. decodes mu-law to PCM16 and upsamples 8 kHz to 16 kHz for the model;
2. streams it to the **Gemini Live API** over a server-to-server WebSocket (speech to speech,
   server-side VAD, function calling), with a Hinglish system prompt and two declared tools;
3. takes the model's 24 kHz PCM16 audio, downsamples to 8 kHz, re-encodes to mu-law, and sends it
   back to Twilio in 20 ms frames;
4. sends a Twilio `clear` event whenever the model reports an interruption, so barge-in is real
   rather than cosmetic;
5. executes function calls in the Durable Object and returns the result to the model mid-call.

Everything is one small JavaScript module deployed to Cloudflare Workers, with no servers to
patch and no vendor SDK in the audio path. `test/sim.mjs` replays a Twilio media stream so the
pipeline can be exercised without burning phone minutes.

## Challenges
Telephony audio is not browser audio: 8 kHz mu-law in, 24 kHz PCM out, 20 ms frames, and a
jitter-sensitive playback path. The first version clipped the opening line because the greeting
was generated before the media stream's `start` event; the fix was to open the model session only
on `start` and to drive the greeting from `setupComplete`. Barge-in needed the `clear` event, not
just stopping playback, or the caller hears a second of stale speech.

## What we learned
Media Streams plus a speech-to-speech model is a better fit for a real call centre than a menu
tree, and the hard parts are the boring ones: sample rates, frame pacing and interruption.

## What's next
Swap the in-code dispatch register for the factory's ERP, add a call summary sent to the dispatch
manager on WhatsApp, and let the agent take a callback number when the answer isn't in the system.

## Built with
twilio, twilio-media-streams, programmable-voice, cloudflare-workers, durable-objects,
gemini-live-api, websockets, javascript
