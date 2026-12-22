# Call audio: plan and record

**Status: on `main` since 0.2.0, milestones 0 to 7 done.** What is still open is in section 7. How to set it up is in the README; how it works now is in `ARCHITECTURE.md` section 3.

Use the browser's microphone and speakers for the phone's calls: the host becomes the phone's Bluetooth hands-free headset, and webscrcpy carries the call audio between that link and the page. Dialling stays on the mirrored screen.

## 1. Scope

In:

- Two-way call audio between one browser tab and the phone paired with the host, 16 kHz mono.
- A toolbar button for it and a mute button beside it.
- Linux hosts with PipeWire 1.4 or newer.
- Added in milestone 7: answer and hang-up buttons, the microphone changing hands between browsers, a choice of microphone and speaker, a level meter, a sign that a call is up, compressed audio.

Out, for this version:

- Everything in section 8 (caller display, call state, and the rest).
- Access protection of its own (decision 3).
- WebRTC, several talkers at once.
- The container image (it cannot reach the host's Bluetooth or PipeWire without extra mounts).
- Acting as a microphone for apps that record outside a call; Android does not route those to a headset.

## 2. Decisions

1. **`bun:ffi` is allowed** in `src/server/callaudio/pipewire.ts` only, against the host's `libpipewire`, and the feature degrades to "not available" without it. `DESIGN_DECISIONS.md` D3 records the exception. Bun's documentation says of its FFI: "experimental, with known bugs and limitations. Do not rely on it in production."
2. **One process.** Asked for on the main thread; built in a worker thread of the same process, because the main thread could not serve PipeWire on time (section 4).
3. **Access protection is deferred.** The feature is opt-in (`CALL_AUDIO=1`) and then as open as the rest of the server.
4. **Minimum PipeWire 1.4.** Older versions are refused with a message.
5. **Audio plus a mute button**, with call control left to the mirrored screen. Milestone 7 added answer and hang up as the phone's own keys; everything that needs the hands-free link's commands is still out.
6. **G.722, not Opus, on the wire.** Opus needs a library on the server: libopus through a second `bun:ffi` binding, or a WebAssembly build as a dependency. D3 allows neither. G.722 is about 250 lines of integer arithmetic that both ends share; it gives 64 kbit/s where Opus would give about 24, a quarter of the 256 there were.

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
- **Endpoint** (`index.ts`, `protocol.ts`): `/ws/call-audio`, status as JSON, audio as binary frames of 16 kHz mono behind one kind byte: G.722 (`common/g722.ts`) between server and page, S16 for scripts. It belongs to the host, not to a stream.
- **Page** (`callAudio.ts`, `callAudioWorklet.ts`, `callDsp.ts`, `callPanel.ts`): the audio context runs at the sound card's rate and a resampler of our own converts, because Firefox refuses to connect a microphone to a context of another rate. The microphone is opened only on the button.
- **Queues** (`common/playout.ts`): one rule for how much audio waits, used by the server's microphone queue and the page's far-end queue.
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
| 80 ms of buffering each way, fixed | Too much on a quiet link and nothing to learn from on a busy one. A first try that started at 20 ms ran dry once in a 20 s call through the Pi | A cushion that follows what it sees (`Playout`): starts at 40 ms, grows by half when the queue runs dry while audio keeps coming, shrinks by an eighth after 20 calm seconds, 10 to 200 ms. A pause on purpose (mute) is not counted as lateness |
| Opus on the wire, later | Needs a native library or WebAssembly on the server (decision 6) | G.722 in TypeScript on both ends; bit-exact with FFmpeg's encoder and decoder on a test signal |
| Hang up is the ENDCALL key | With no call, Android takes that key for "sleep" (`mWakefulness=Asleep` on the emulator), which locks a phone with a PIN | The button is enabled only while the link carries a call's audio |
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
| 7 | Loopback check in the repository and in CI; shorter delay; a sign that a call is up; microphone handover; answer and hang up; G.722; device choice and level meter | `bun run loopback`: 9 checks, also in a bare Debian 13 container. Delay socket to socket through the loopback: 109 ms before, 85 to 96 ms at the start of a call now and 68 to 70 ms after a calm minute and a half; one minute with all 22 cores busy cost 1 of 75 tones in the worst half minute and raised the delay to about 125 ms, which was back at 86 ms a minute after the load ended and at 68 to 75 ms after two. From a scripted microphone to the output of Chrome's audio context: 190 to 194 ms before, 147 ms now, 125 ms once the page's cushion had settled. Chrome 159: 26 checks of the page (buttons, pulse and note, both directions in G.722, mute and meter, device panel, a second browser taking the microphone, answer and hang up against a call made by the emulator's modem); Firefox 162: the same without the speaker choice and the call keys, 23 checks. `bun run smoke` 17/17 on the emulator. One call to voicemail through the Pi with the final build: 25 of 25 tones in the uplink, each 100 ms long as sent, 238 ms after they were spoken (222 to 272), which is 218 ms after their frame was sent where milestone 6 measured 296 to 299; no dry queue logged; Chrome as the microphone reached the uplink; the toolbar's hang-up button ended the call 18 s in (call state 2 to 0, the call's audio gone 2.7 s after the click) |
| 8 | Review of milestone 7 | Fixed: a second press of hang up within the seconds the call's audio outlives the call reached a phone with no call (one key per call now); a cushion grown to its ceiling together with pulls or frames larger than 40 ms could never start playing again (the start is capped at the queue's capacity); a dry run did not restart the count towards shrinking; of two microphones chosen in quick succession the slower one won; the device panel could reopen after it was closed; a dry queue in the last seconds of a call went unlogged. The loopback check no longer fails on a tone split by one lost cycle, listens for silence at every pitch, and leaves nothing behind when interrupted while starting. Checked: 237 unit tests, the loopback's 9 checks, 10 checks of the page in Chrome 159 with four presses of hang up sending one key against a call on the emulator |
| 9 | Hang up when the other side already has | The button now asks the phone whether it has a call (`/api/devices/call-state`: a SIM slot not idle and a call Telecom would end) and sends its key only then; it is no longer greyed out by the call's audio, so it also rejects a call that rings without audio. On the emulator, three runs of nine checks in Chrome 159: no call, no key and the phone awake; a press in the first instant of ringing sent nothing (Telecom did not have the call yet) and the next one rejected it; after the far side hung up a connected call, nothing sent; a connected call ended by one key for four presses. A call that is being picked up stays ANSWERED in Telecom for about a second, and the key ends it there too. One call on the Pixel 8a showed its Telecom line differs from the emulator's (a `tId=` before the state), which the first version of the check would not have read: the button would have sent nothing on that phone. `bun run smoke` has a step for the route. With 0.2.2 on the Raspberry Pi, the button in headless Chromium against the Pixel 8a on its lock screen: with no call it sent nothing and the phone stayed awake; it ended a call to voicemail; and half a second after another such call was ended on the phone, its audio still up, it sent nothing (the screen went off two seconds later on the lock screen's own timeout, as the phone's log says) |

## 6. Risks as they stand

| Risk | State |
|---|---|
| Bun's FFI is experimental, and a crash in it takes the whole server down | Unchanged. One crash was seen during development and fixed (section 4). The library is opened only with `CALL_AUDIO=1` |
| Calls are silently routed to the host | Inherent: while the phone is connected over Bluetooth it sends every call there. The README says so first |
| Privacy | Opt-in on the server; microphone only on the button; red while live; mute; one talker. No password requirement (decision 3) |
| Echo with loudspeakers | Echo cancellation is requested from the browser; not tried with a real room |
| Struct layouts typed by hand | For PipeWire 1.4 on 64-bit little-endian. Versions below 1.4 are refused; a later version that changes a layout would not be noticed |
| Delay | 10 to 200 ms of cushion each way, 40 to start with, on top of Bluetooth and the network. The microphone direction is about 240 ms on a real call; the other direction was measured only through the loopback |
| A gap when the link turns bad | The cushion grows only after the queue has run dry, so the first late delivery of a call is heard as a gap of some tens of milliseconds. The server logs how often that happened when the call ends |
| Hanging up at the moment the other side does | The key is sent only after the phone itself said it has a call, so the window is no longer the 2 to 3 s its audio outlives it but the round trip between that answer and the key. A VoIP call is not a call to that check: the button sends nothing there |
| Old G.722 frames after a quick off and on | On a slow link, frames packed before the switch-off can arrive after the new decoder exists; expect a short artifact, since the coder's state decays. Not seen |

## 7. Open

- A person on both ends: every check used test signals.
- Incoming calls, calls longer than a voicemail greeting (it hangs up after about 55 s), VoIP apps.
- The delay from the far end to the browser on a real call; through the loopback it is measured.
- Answering an incoming call with the button on a real phone (it was a call made by the emulator's modem), and hang up on a real phone for a call that rings or one the far side ended: the far side's hang-up was played by the phone's own key.
- What the hang-up key does in a VoIP app's call; the button sends nothing there.
- The cushion on a link worse than a LAN: a phone's data connection, a busy Wi-Fi.
- How G.722 sounds to a person; it was checked with tones and against FFmpeg.
- Whether the link comes back when the phone leaves and returns, as opposed to the host rebooting.
- Firefox by hand; it was driven headless.
- A password requirement for the feature.
- `CallAudioStatus.link` between calls: the server could ask BlueZ which phone is connected instead of waiting for the first call.

## 8. After this version

None of this is tested or designed.

| Addition | What it needs |
|---|---|
| A password requirement for call audio | Refuse to enable the feature while no password is set |
| Reject, dial, keypad tones; answer and hang up that know the call's state | The hands-free link carries these commands. PipeWire 1.4 exposes them on a D-Bus telephony interface, so the server needs a D-Bus client. Answer and hang up exist as the phone's keys (milestone 7) |
| Incoming-call banner with the caller's number, call state (ringing, active, held) | The same D-Bus interface, plus a status channel to every open page |
| Phone signal and battery in the page | Reported over the same link; adb already gives battery |
| Opus on the wire | From 64 kbit/s each way to about 24, if decision 6 is revisited |
| VoIP apps (WhatsApp, Signal) | Nothing to build if Android routes them to the headset like a normal call; unknown until tried |
| Several phones on one host | One hands-free link per phone and a way to tell them apart; untested whether one adapter holds two |
