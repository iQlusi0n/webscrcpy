# Call audio: plan and record

**Status: built on branch `feature/call-audio`, milestones 0 to 5 done.** What is still open is in section 7. How to set it up is in the README; how it works now is in `ARCHITECTURE.md` section 3.

Use the browser's microphone and speakers for the phone's calls: the host becomes the phone's Bluetooth hands-free headset, and webscrcpy carries the call audio between that link and the page. Dialling and answering stay on the mirrored screen.

## 1. Scope

In:

- Two-way call audio between one browser tab and the phone paired with the host, 16 kHz mono.
- A toolbar button for it and a mute button beside it.
- Linux hosts with PipeWire 1.4 or newer.

Out, for this version:

- Everything in section 8 (call control, caller display, and the rest).
- Access protection of its own (decision 3).
- Opus on the wire, WebRTC, several talkers at once.
- The container image (it cannot reach the host's Bluetooth or PipeWire without extra mounts).
- Acting as a microphone for apps that record outside a call; Android does not route those to a headset.

## 2. Decisions

1. **`bun:ffi` is allowed** in `src/server/callaudio/pipewire.ts` only, against the host's `libpipewire`, and the feature degrades to "not available" without it. `DESIGN_DECISIONS.md` D3 records the exception. Bun's documentation says of its FFI: "experimental, with known bugs and limitations. Do not rely on it in production."
2. **One process.** Asked for on the main thread; built in a worker thread of the same process, because the main thread could not serve PipeWire on time (section 4).
3. **Access protection is deferred.** The feature is opt-in (`CALL_AUDIO=1`) and then as open as the rest of the server.
4. **Minimum PipeWire 1.4.** Older versions are refused with a message.
5. **Audio plus a mute button**, with call control left to the mirrored screen.

## 3. Design as built

```mermaid
flowchart LR
  subgraph Browser
    M[microphone worklet] --> W1[WebSocket /ws/call-audio]
    W1 --> P[playback worklet]
  end
  subgraph "webscrcpy (one process)"
    S[main thread: auth, routing, one-talker rule] <-->|messages: PCM + status| H[worker thread: bun:ffi + libpipewire]
  end
  subgraph Host
    PW[PipeWire + WirePlumber, hands-free role] <-->|Bluetooth| Phone
  end
  W1 <--> S
  H <-->|two streams| PW
```

- **Binding** (`pipewire.ts`): loads `libpipewire-0.3.so.0` when the feature is enabled, watches the registry, opens one capture and one playback stream on the phone's nodes, and pumps PipeWire's loop from its own thread. The format parameter and every struct are written by hand; the format bytes are pinned against C output in a unit test.
- **Worker** (`graphWorker.ts`, `workerGraph.ts`): the binding's thread and its proxy. The session sees one interface (`graph.ts`) and is tested against a fake of it.
- **Session** (`session.ts`): pairs the phone's source and sink by Bluetooth address, opens the streams while both exist, reconnects when the daemon goes away, lets the first socket that talks hold the microphone.
- **Endpoint** (`index.ts`, `protocol.ts`): `/ws/call-audio`, status as JSON, audio as binary frames of 16 kHz mono S16 behind one kind byte. It belongs to the host, not to a stream.
- **Page** (`callAudio.ts`, `callAudioWorklet.ts`, `callDsp.ts`): the audio context runs at the sound card's rate and a resampler of our own converts, because Firefox refuses to connect a microphone to a context of another rate. The microphone is opened only on the button.
- **Host** (`contrib/wireplumber/`, `contrib/systemd/call-audio.conf`): hands-free role only, no seat needed, reconnect to the phone, and no automatic links for the phone's nodes.

## 4. What changed on the way

| Planned | Found | Built |
|---|---|---|
| Pump PipeWire from the server's main thread on a timer | Every pause of that thread longer than a graph cycle (about 10 ms) was a gap: 116 gaps in 10 minutes under load. In a worker on a timer, late timers did the same | A worker thread that blocks inside PipeWire until the next cycle |
| A wrong pointer segfaults | The first one was not a wrong offset: a struct kept alive only by a closure was collected, and PipeWire called through it | Every struct PipeWire points at is held in a field |
| The page shows the button on the device whose address matches the link | The graph shows this phone only while a call's audio is up, so between calls there is no link to match | The button is offered on every device with a Bluetooth address unless the link names another one |
| The spike's WirePlumber file is enough | With a default output present (PipeWire's own dummy one counts) WirePlumber linked the far end to it and its monitor into the call: the caller heard themselves at full level | One more rule in the shipped file: no automatic links for the phone's nodes |
| A core error means the daemon is gone | The daemon also reports ordinary errors there, one whenever a node disappears under a stream | Only `-EPIPE` ends the connection |
| 60 ms of buffering each way | The server's queue ran empty once in a test whose sender was up to 30 ms late | 80 ms each way |
| A full queue drops what is over its limit | It then stays full: after one stall of the reader the whole 240 ms is the delay for the rest of the call, and audio sent before the phone's sink is running waits the same way (shown on the queue alone, not seen on a call) | Over the limit the queue falls back to the 80 ms it starts playing at, and nothing is queued until the stream is running |
| A callback lives as long as the connection | Each stream left its two behind until the connection closed; a stream retried once a second leaves four a second | A stream's callbacks are closed with it |
| Memory is alive while a call reads it | Strings and a format block that were only pointed at from another block had no reference left by the time of the call. Not seen to fail | Parked in a module-level list, or held by the stream, until the call has returned |
| A library that is too old is reported and retried | Every retry opened the library again and left its compiled bindings behind, about 23 KiB per six functions | The verdict is remembered; the library is opened once |
| The streams end with their nodes | They were only ever opened when none was open: a second phone, or a node replaced under its old name, was not followed | The session remembers the node ids the streams were opened for and moves them when the pair changes |
| The tooltip says why call audio is off | A touch screen has no tooltip, and a refused microphone showed nothing else; a microphone unplugged mid-call left the button red and the call's microphone taken | A note over the picture for five seconds; a track that ends switches call audio off and gives the microphone back |

## 5. Milestones and what their checks showed

| # | Work | Result |
|---|---|---|
| 0 | Record the decisions | In `DESIGN_DECISIONS.md` D3 and `ARCHITECTURE.md` section 5 |
| 1 | The binding, no Bluetooth | A tone through a loopback came back bit-identical at 48 kHz (384 000 of 384 000 samples) and with 92 dB signal-to-noise at 16 kHz; 200 stream and 50 connection open/close cycles with no crash and no descriptor left; 10 minutes under a relayed video stream and 71 uploads of 100 MB: 14 gaps of about 10 ms, at the times a path made of `pw-play` and `pw-record` on the same graph had them (that graph ran without real-time priority). Not zero, and not attributable to webscrcpy |
| 2 | Endpoint, session, device address | A scripted client exchanged audio through the loopback; the one-talker rule held; the fake phone going away and coming back, and the daemon killed and restarted, were followed and reported; without `CALL_AUDIO=1` the endpoint answers 404 |
| 3 | Page | In Chrome 159 and Firefox 162 with fake microphones: the microphone reached the call's side, the far end reached the browser's output, mute silenced the first only, switching off silenced both |
| 4 | Real host and calls (Raspberry Pi 5, Pixel 8a, five calls to voicemail) | Under the service user's lingering PipeWire session and the systemd unit's sandbox. All 24 test bursts sent as the microphone arrived in a tap of the phone's uplink, 300 ms long and 1 s apart as sent; the far end arrived gap-free (39.6 s of audio in 39.5 s); with the shipped WirePlumber file the uplink between bursts was at -100 dBFS (-16 dBFS before the rule); after a reboot of the host the server, its PipeWire session and the phone's Bluetooth connection were all up when checked 65 s after boot, and the next call worked with Chrome as the microphone, muting included. From sending a burst to the tap delivering it: 269 to 341 ms, median 311 ms, over Wi-Fi and an SSH tunnel and including the tap's own delay |
| 5 | Docs, smoke step, CI | README and architecture updated; `bun run smoke` has a `callaudio` step that is skipped where the feature is off; CI and the release workflow start the binary with `CALL_AUDIO=1` and fail if the worker did not load |
| 6 | Review of the whole (the last six rows of section 4) | Loopback: 6 s of a counting signal back without a break, 107 ms after it was written; 3 callbacks left after 200 stream pairs, where each pair used to leave four more; through the server 109 ms socket to socket, and again after the fake phone's nodes were replaced. Chrome 159: 15 checks of the page (on, mute, a microphone taken away, a refusal, a second talker, an unanswered prompt); Firefox 162: on, mute, off. One more call to voicemail through the Pi: 27 of 27 sounds in the uplink, 202–204 ms long as sent 200, 296–299 ms after they were sent |

## 6. Risks as they stand

| Risk | State |
|---|---|
| Bun's FFI is experimental, and a crash in it takes the whole server down | Unchanged. One crash was seen during development and fixed (section 4). The library is opened only with `CALL_AUDIO=1` |
| Calls are silently routed to the host | Inherent: while the phone is connected over Bluetooth it sends every call there. The README says so first |
| Privacy | Opt-in on the server; microphone only on the button; red while live; mute; one talker. No password requirement (decision 3) |
| Echo with loudspeakers | Echo cancellation is requested from the browser; not tried with a real room |
| Struct layouts typed by hand | For PipeWire 1.4 on 64-bit little-endian. Versions below 1.4 are refused; a later version that changes a layout would not be noticed |
| Delay | About 80 ms of buffering each way on top of Bluetooth and the network; only the microphone direction was measured |

## 7. Open

- A person on both ends: every check used test signals.
- Incoming calls, calls longer than a voicemail greeting (it hangs up after about 55 s), VoIP apps.
- The delay from the far end to the browser.
- Whether the link comes back when the phone leaves and returns, as opposed to the host rebooting.
- Firefox by hand; it was driven headless.
- A password requirement for the feature.
- `CallAudioStatus.link` between calls: the server could ask BlueZ which phone is connected instead of waiting for the first call.

## 8. After this version

None of this is tested or designed.

| Addition | What it needs |
|---|---|
| A password requirement for call audio | Refuse to enable the feature while no password is set |
| Answer, reject, hang up, dial, keypad tones | The hands-free link carries these commands. PipeWire 1.4 exposes them on a D-Bus telephony interface, so the server needs a D-Bus client |
| Incoming-call banner with the caller's number, call state (ringing, active, held) | The same D-Bus interface, plus a status channel to every open page |
| Phone signal and battery in the page | Reported over the same link; adb already gives battery |
| Opus on the wire | Cuts about 256 kbit/s each way to about 24; matters only off the LAN |
| VoIP apps (WhatsApp, Signal) | Nothing to build if Android routes them to the headset like a normal call; unknown until tried |
| Several phones on one host | One hands-free link per phone and a way to tell them apart; untested whether one adapter holds two |
