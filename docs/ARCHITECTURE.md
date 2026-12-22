# Architecture & contributor guide

For anyone (human or LLM) changing this codebase. Read `DESIGN_DECISIONS.md` first; this doc is the *how* that follows from those decisions. `SCRCPY_PROTOCOL.md` is authoritative for anything on the device wire.

## 1. Layout

```
src/common/        shared contracts — browser + Bun, Web APIs only, no node:/bun: imports
  scrcpy.ts          scrcpy 5.0 constants: message types, codec ids, flag bits, fixed-point helpers
  protocol.ts        browser⇄server WebSocket contracts: /ws/* endpoints, channel mux, message shapes
  api.ts             HTTP route contract: every path, body and response type
  validate.ts        allowlist validators for every string that reaches adb or device argv
  g722.ts            ITU-T G.722 at 64 kbit/s, call audio's compressed form: the same code packs at one end and unpacks at the other
  playout.ts         how much audio a playout queue keeps waiting; the server's queue and the page's both ask it
src/server/        Bun server
  app.ts             slice boundary: AppRouter, AppServices, RequestContext, WsHandlers, Gate
  index.ts           composition root + --healthcheck; embed.ts pins browser assets into the binary
  http.ts            Router (Bun.serve fetch+websocket), SocketRegistry, body cap, error envelopes
  security.ts        host allowlist → origin → token cookie → frame headers; X-Forwarded-Proto from loopback only
  config.ts          env > config.json > defaults; data root
  auth/              one optional password: scrypt, lockout, sliding session, mode off|password
  db/                bun:sqlite, PRAGMA user_version migrations, stores
  routes/            config / auth / settings / labels
  adb/               everything that touches a device (registered via registerAdb)
    service.ts         adb discovery, daemon start, AdbServerClient, per-serial Adb cache, one-shot shell
    tracker.ts         host:track-devices → DeviceDescriptor, /ws/devices
    scrcpy.ts          /ws/stream session: options, tunnel, launch, forwarding, congestion, teardown
    tunnel.ts          loopback-only reverse-tunnel listener (Bun.listen) + AdbSocket adapter
    frames.ts          12-byte header parse, channel framing, SocketReader
    congestion.ts      pure shed/resume state machine (4 MiB / 1 MiB)
    options.ts         query → scrcpy argv (non-defaults only), SDK gates, audio fallback
    probe.ts           /ws/probe: wm size/density, encoder lists
    shell.ts           /ws/shell: shell,v2,pty over Tango
    files.ts           /ws/files: sync: list/stat/pull/push with id-prefixed binary frames
    routes.ts          /api/devices/* (connect, screen-state, call-state, sleep-wake, files/delete)
    ws.ts              close-with-reason (≤123 B), drain waiter, LiveSockets + shutdown hook
  callaudio/         call audio over the host's Bluetooth hands-free link (registered only with CALL_AUDIO=1)
    index.ts           /ws/call-audio: status to every socket, audio to those that joined
    session.ts         finds the phone's two audio nodes, keeps streams on them during a call, one talker
    graph.ts           the audio graph as the session needs it (interface), format bytes, playback queue
    pipewire.ts        that interface on libpipewire through bun:ffi; the ONLY file that may import bun:ffi
    graphWorker.ts     worker entry that runs pipewire.ts; workerGraph.ts is its proxy on the main thread
src/app/           browser (vanilla TS, no framework)
  index.ts api.ts    bootstrap, theme first-paint, typed fetch wrapper
  filesClient.ts     /ws/files client pieces shared by the files modal and drop-push (upload ack window)
  stream/            the stream engine; `startStream(opts): StreamHandle` is its only public surface
    types.ts           slice boundary (StreamOptions / StreamHandle / StreamStats)
    demuxer.ts         WebSocket, channel strip, header parse, device-message reassembly
    codec.ts           WebCodecs probing, SPS/VPS/OBU parsing, avcC/hvcC/av1C, Annex-B→length-prefixed
    video.ts audio.ts  VideoDecoder/canvas with watchdog+recovery; AudioDecoder/worklet
    audioWorklet.ts    the worklet's source text; build-web.ts writes it out as /audio-worklet.js
    callAudio.ts       /ws/call-audio client: microphone capture and far-end playback for the toolbar's call buttons
    callAudioWorklet.ts callDsp.ts   its AudioWorklet module (bundled on its own) and the resampler and queue it uses
    callPanel.ts       the choice of microphone and speaker, shown over the picture
    control.ts         byte-exact encoders for every ControlMsg (tested against upstream vectors)
    input/             pointerState (pure), touch (DOM adapter), dpad, keyboard, text, uhid, clipboard
    toolbar.ts stats.ts dropPush.ts
  ui/                home, device cards/list, modals (configure/stream/shell/files/settings), login
tests/             bun test; pure units only — no device, no network except tests/adb/tunnel (loopback)
scripts/           build; smoke-device.ts = `bun run smoke`, the device-path check against a running server;
                   ci-device-smoke.sh starts the built binary and runs it (CI's emulator job, also usable locally);
                   call-audio-loopback.ts = `bun run loopback`, call audio end to end on a PipeWire of its own
.github/workflows/ ci.yml: check + build, the call-audio loopback in a Debian 13 container, the smoke against an Android 14 emulator
assets/scrcpy-server   v5.0 jar, SHA-256 verified against Genymobile's signed SHA256SUMS.txt
contrib/systemd/   example units; Dockerfile + docker-compose.yml at root
contrib/wireplumber/  the host configuration call audio needs
```

## 2. Slice contracts (change these deliberately)

Four slices were built in parallel against three frozen interfaces. Keep them stable; extend additively.

| Boundary | File | Consumers |
|---|---|---|
| HTTP + WS shapes | `src/common/api.ts`, `src/common/protocol.ts` | server routes, `src/app/api.ts`, every modal |
| Server composition | `src/server/app.ts` | `src/server/adb/**` sees the server **only** through `AppRouter`/`AppServices` |
| Stream engine | `src/app/stream/types.ts` | `src/app/ui/**` treats `startStream` as a black box |

Rule of thumb: UI never imports from `stream/*` except `index.ts`/`types.ts` (one exception today: `ui/configureModal.ts` imports the encoder matcher from `stream/codec.ts` so there is one codec-naming convention).

## 3. Data flow (one stream)

```
browser ConfigureModal ──/ws/probe──▶ probe.ts ──shell: wm size, dumpsys──▶ device
browser startStream ──/ws/stream?serial&codec…──▶ scrcpy.ts
   scrcpy.ts: validate query → SDK gates → push jar (sync:) → reverse tunnel on 127.0.0.1:0
              → app_process … Server 5.0 key=value → accept video/audio/control
   device ──scrcpy sockets──▶ frames.ts ──[ch][12B hdr][data]──▶ WebSocket ──▶ demuxer.ts
   demuxer ──config pkt──▶ codec.ts (description) ──▶ video.ts VideoDecoder ──▶ canvas
   input/* ──control.ts bytes──▶ [0x02][msg] ──▶ scrcpy.ts ──▶ control socket (raw)
```

Invariants worth knowing before touching this path:
- Media frame headers are forwarded **verbatim**; the server never re-encodes or parses codec data.
- `METADATA` is sent exactly once, before any media; `SESSION` on every rotation; audio opens with a u32 that may be the `0`/`1` sentinel.
- H.264/H.265 chunks must be **re-framed to length-prefixed** before `decode()` because a `description` is configured (`annexBToLengthPrefixed`). AV1/VP8/VP9 pass through.
- Touch sends only `DOWN`/`UP`/`MOVE` per pointer id — never `POINTER_*`/`CANCEL`; scrcpy 5.0 derives the multi-pointer form (`PointerState` is the single source of truth).
- `CONTROL` frames that arrive before the control socket exists are queued (≤64) and flushed after `METADATA`.
- Congestion: never shed config packets; resume only at a keyframe after one `RESET_VIDEO`.
- Reverse tunnel binds loopback only; `tunnelForward` is forced when `ADB_SERVER` is remote (reverse terminates at the adb *server's* loopback). The rule and the listener are dropped as soon as every scrcpy socket has connected, as scrcpy's own client does, so a server killed mid-stream leaves nothing on the device.
- Every `release()`/`stop()`/`end()` is idempotent and runs the full teardown; `onError` xor `onDisconnect` fires exactly once.
- The AV1 config packet is a 4-byte `av1C` record (MediaCodec `csd-0`), not a sequence-header OBU; the codec string comes from it, with the first keyframe's sequence header as fallback.
- Typed text: a keycode is used only when the event's own modifiers reproduce `event.key` on a US layout; otherwise the character is sent. scrcpy silently drops what it cannot synthesise (anything but ASCII and its dead-key compositions), so such text is pasted with `SET_CLIPBOARD`. Pastes must not overlap: the device reads the clipboard some time after the ack, so a second paste sent too soon is inserted twice. `TextOutbox` (`input/text.ts`) keeps one paste in flight until its ack plus a settle delay, queues everything the keyboard sends meanwhile in order, joins adjacent texts, and recognises the device's echo of its own pastes so they never reach the host clipboard.
- On connect the stream view takes focus unless it is already inside or the user is in a text field: keys are forwarded only from inside the view, and a host dialog leaves focus on its Close button.
- Uploads are flow-controlled by the protocol, not by backpressure (Bun does not await async `message` handlers): the client keeps at most `FILES_PUSH_WINDOW` unacknowledged bytes in flight and the server fails a push that exceeds twice that.
- Process policy: an unhandled rejection is logged and the server keeps running (one device socket must not take every session down); an uncaught exception exits 1 for the service manager to restart. Shutdown runs the hooks (device teardown, `GOING_AWAY` closes, DB backup) **before** force-closing sockets.
- The stream view sizes itself: the video area is the largest box with the picture's aspect ratio inside the host's `--stream-max-width`/`--stream-max-height` (set by the modal; default the viewport), from `--video-width`/`--video-height` that `video.ts` publishes on every size change. The host must not size it from its own content (the modal title once decided how large the picture was). The toolbar sits beside a portrait picture and along the top of a landscape one (`.stream-landscape`), and the fit subtracts its thickness from that axis. When its buttons would not all be visible it wraps into 2 or 4 lines (`--stream-toolbar-lines`, chosen by `toolbar.ts` by measuring), so no button is ever clipped in a short or narrow window.
- UHID devices are recreated on every new scrcpy-server (refresh). The device discards reports until it has registered the new HID device and scrcpy sends no ready signal, so the current keyboard/mouse state is replayed a few times after the create (`REPLAY_DELAYS_MS`); a report is a full snapshot, so the replay is idempotent. Sending it once right after the create does nothing (measured).
- Uploads never replace silently: drop-push `stat`s its target and asks in the toast; the files modal checks its listing and asks in a confirm.
- `/ws/files` keeps two `sync:` sockets per browser socket: one for listings and stats, one that transfers queue on. A `sync:` socket answers one request at a time, so with a single one a folder listing waited for the upload ahead of it. A kept socket can be dead without anyone knowing (the device dropped off and came back): a listing, a stat or a download that has sent nothing is repeated once on a fresh socket, and an upload tries a reused socket with an `lstat` before it tells the browser to send.
- An upload must be exactly as long as its `push` announced: more fails at once, fewer fails at `push-end`, and the partial file is removed. A refused request is answered under its own id.
- Wheel input is counted in notches, Android's unit: scrcpy carries notches / 16 clamped to [-1, 1] and the device multiplies by 16 again. One browser notch is 100 px (or 3 lines); deltas arriving between two sends are added up, not replaced.
- adb going away is not final. The tracker keeps retrying and, when the daemon is the server's own (no `ADB_SERVER`), starts it again; `adb connect` is bounded (`CONNECT_TIMEOUT_MS`) because adb itself waits minutes on an address that drops packets, and "already connected" counts as success.
- When a stream fails to start, the reason shown is scrcpy-server's own last error line ("Display 99 not found"), waited for briefly (`STARTUP_ERROR_WAIT_MS`), not the socket error that follows it. Text for the user goes through `describeForUser`, which replaces the client library's wording for a lost device.
- Labels live in the database, not in the tracker: a change is re-announced to every open `/ws/devices` through `AppServices.onLabelChange`.
- `registerAdb` hands the core an `AdbHandle`: `status()` is read per request, so `/api/config` follows adb going away and coming back (a `/ws/devices` opened meanwhile is told at once), and `hasDevice()` lets the settings and label routes refuse a serial that is neither attached nor stored already.

Call audio (`src/server/callaudio/`, `docs/plans/call-audio.md` for how it got this way):

```
phone ⇄ Bluetooth hands-free ⇄ PipeWire + WirePlumber on the host: nodes bluez_input.<addr> (far end), bluez_output.<addr> (our microphone)
   pipewire.ts (worker thread): one capture and one playback stream on those nodes, mono S16 16 kHz
   ⇄ messages ⇄ session.ts (main thread) ⇄ index.ts ⇄ /ws/call-audio (G.722) ⇄ callAudio.ts ⇄ callAudioWorklet.ts ⇄ microphone and speakers
```

- PipeWire must be served within one graph cycle, about 10 ms; late by more, and that cycle's audio is lost. So the binding runs in a worker thread that does nothing else, and with a stream open it blocks inside `pw_loop_iterate` until the next cycle. On the main thread, or on a timer, every pause and every late timer was an audible gap (measured).
- Both ends keep audio waiting against the main threads in between, which are not punctual: the server before the worker plays the microphone, the page before it plays the far end. That cushion, not the network, is most of the delay we add, and how long it is belongs to `Playout` (`common/playout.ts`), which both queues ask: 40 ms to start with, half as much again each time the queue ran dry while audio kept coming, an eighth less after twenty seconds in which no more than half of it was used, never under 10 ms or over 200. It was a fixed 80 ms each way before. Playing never waits for more than the queue's capacity can hold, or a large cushion with large pulls would keep it silent for good. What stays above the cushion for two seconds (a reader that stalled) is dropped; a source that stops on purpose (mute, nobody talking) is not treated as late, and what it left behind is not played when it starts again; the server queues nothing until the phone's sink is running.
- On the wire the audio is G.722 (`common/g722.ts`): 64 kbit/s instead of 256, with the same code packing and unpacking on both ends, so it needs no library on the host and no codec in the browser. Opus would be a third of that again, but the server would need libopus (a second native library) or a WebAssembly build of it, and D3 rules both out. G.722 carries state from byte to byte: each direction of each socket has its own coder, new at every `join`, and a frame is packed only once it is certain to be sent (the page packs after deciding to send, the server after its backlog check). A decoder that missed a frame would be out of step with its encoder until both forgot. S16 stays in the protocol for scripts.
- One browser talks; the others in the call listen. The first to send a frame holds the microphone until it leaves, or until another one sends `take`: the toolbar shows that button, in place of mute, to whoever is not the talker.
- Answer and hang up are the phone's own CALL and ENDCALL keys, sent over the stream's control channel like every toolbar key. With no call to end, Android takes ENDCALL for "go to sleep" (seen on Android 14), which on a phone with a PIN means locked. The call's audio is no guide: it outlives the call by two or three seconds and is not there at all while a phone rings without playing its ringtone to the headset. So a press of hang up first asks the phone (`GET /api/devices/call-state`) and the key follows only into a call, ringing or connected, a network round trip after the phone said so. A call, to that route, is a SIM slot that is not idle in `dumpsys telephony.registry` and a call in `dumpsys telecom` in a state Telecom ends on that key: Telecom is who the key is handed to, and a call rings in the registry a moment before Telecom has it (a key sent in that moment ended nothing, seen on the emulator). The button is disabled while it asks, and after a key until the call's audio is gone. A call that is not a telephone call (a VoIP app) is "no call" to this check: nothing is sent, since nobody has seen what ENDCALL does there. CALL with nothing ringing opens the dialler.
- Every struct PipeWire keeps a pointer to is held in a field for as long as PipeWire has it. A struct only a closure "kept alive" was collected and PipeWire called through the freed memory. Memory a call reads through another block's pointer is held the same way until the call returns, and a stream's callbacks are closed with the stream, not with the connection.
- The phone's nodes exist only while a call's audio is up, and for a phone that negotiates the codec that is also the first moment the graph shows the phone at all. `CallAudioStatus.link` is therefore usually null between calls, and the page offers call audio on any device that reports a Bluetooth address unless `link` names another one.
- In the hands-free role the phone's nodes are streams, and WirePlumber links streams to the default devices: the far end to the output, the default input into the call. The shipped WirePlumber file switches that off for them; webscrcpy's own streams name their target and are still linked.
- The streams stay open for the whole call and play silence when nobody talks: opening or closing one mid-call was audible to the far end.
- A core error is the end of the connection only when it is `-EPIPE`; the daemon reports ordinary request errors on the same channel (one arrives whenever a node disappears under a stream).
- A second entry point in a compiled binary lives under its path from the entry points' common directory. `workerGraph.ts` depends on that; CI starts the binary with `CALL_AUDIO=1` and fails if the worker did not load.
- `bun run loopback` is the check for anything under `src/server/callaudio/` and for the protocol: it starts a PipeWire and WirePlumber of its own, a `pw-loopback` named like a phone's two nodes, and the built binary, and plays two browsers with two sockets. It prints the delay it measured; `--soak SECONDS` keeps talking, for watching the cushion. It never touches the desktop's audio. CI runs it in a Debian 13 container, since the binding needs PipeWire 1.4.

## 4. Security invariants

Order on every request: `//` in path → 404 · Host allowlist → Origin==Host on `/api` + non-GET → `wsc_token` on `/api/*` (exempt: `GET /api/config`) and **all** WS upgrades → auth gate (`password` mode) → route. Cookies: `wsc_token` Strict, `wsc_sid` Lax; `Secure`/`Partitioned` only when the loopback peer says `X-Forwarded-Proto: https`. Any string bound for adb or device argv passes a `validate.ts` guard first — add a guard, don't add a call site that skips one. Sessionless sockets (mode `off`) are tracked and closed when a password is set. The session slides on HTTP requests **and** WebSocket upgrades; whichever moves the DB expiry re-issues `wsc_sid` on its own response (the 101 for an upgrade), because the next request inside the touch interval will not. Setting or changing the password revokes every session and signs the caller in again in the same response.

`/ws/call-audio` is gated like every other socket and has nothing of its own: with no password set, whoever reaches the page can hear and speak in a call. Requiring a password for `CALL_AUDIO=1` is an open item in the plan.

Every response carries a Content-Security-Policy: scripts, styles, connections and images from the server's own origin only (`script-src 'self'`, no inline script, no `eval`, no `blob:`), `object-src 'none'`, `base-uri 'none'`, and `frame-ancestors 'self'` plus the configured embedders. Two concessions, both needed: `style-src 'unsafe-inline'` because xterm writes a `<style>` element, and `data:`/`blob:` images. Anything new the page loads must come from `dist/public` (that is why the audio worklet is a file, not a blob URL); check the browser console for `securitypolicyviolation` after touching what the page loads.

## 5. Project rules (enforced; CI is `bun run check`)

- Bun ≥ 1.4.2 only. **No native addons, ever.** Nothing with a `.node` binary may be added. `bun:ffi` is allowed in `src/server/callaudio/pipewire.ts` and nowhere else (DESIGN_DECISIONS D3).
- TypeScript strict + `noUncheckedIndexedAccess`; no `any`; no non-null `!` in `src/` (use guards or `?? 0`); tests may use `!` on fixtures.
- Public types are named and exported from the owning module — never `ReturnType<typeof fn>`.
- Static string lookup tables are `Record<K, V>`; `Set`/`Map` only for dynamic membership.
- No one-line wrapper functions unless the name is a domain contract or a type guard.
- Browser code (`src/app`, `src/common`) imports Web APIs only; `node:`/`bun:` are server-side.
- Biome: 2-space, double quotes, 120 cols, `useImportType`, no unused imports/variables. Suppress a rule only with a reason comment on the exact line (see `scrcpy.ts` FourCC table, `[hidden] !important`).
- Logging to stdout/stderr only (`<ISO> [tag] [LEVEL] msg`); systemd/docker own files and rotation.
- Tests: pure units for protocol/state machines/validators. Don't pin wording or wiring. Anything needing a device is a smoke step (`scripts/smoke-device.ts`), not a test.

## 6. Verification status

**Verified by unit tests / compiled binary**: control-message encoders byte-exact vs scrcpy's `test_control_msg_serialize.c`; device-message reassembly; every HTTP security layer, auth mode transitions, lockout, socket revocation (4401), shutdown hooks + DB backup.

**Verified on an Android 14 emulator** (AOSP x86_64, software encoders), in both reverse- and forward-tunnel mode, with `bun run smoke` (18 steps: probe, stream, control, multi-touch, rotation, keys, teardown, concurrent viewers, aborted setups, audio packets, all five video codecs, shell, files, power, the call state, and call audio where the server offers it; CI runs it on every push) and by hand in headless Chromium: H.264/AV1/VP8/VP9 decode to the canvas, click and typed text reach the device, UHID keyboard typing and held-key replay across a refresh, shell modal, files modal (symlinked directories, upload, download, delete, 160 MiB upload with flat server memory), drop-push with its replace prompt (through a synthetic drop event), portrait/landscape layouts in four window sizes, session cookie re-issued on a WebSocket upgrade, reconnect after a server restart, SIGTERM with a live stream (`1001` to clients, reverse rule removed, no scrcpy process left).

**Verified on a Pixel 8a** (Android 17, Tensor G3 hardware encoders) over USB from a Raspberry Pi 5 running the arm64 binary, through an SSH tunnel: the smoke in both tunnel modes (the sleep/wake step once, before it was made to skip PIN-locked devices), H.264/AV1/VP8/VP9 in Chromium at 60 fps with the server at about 2% of one Pi core, taps in both orientations, typing including fast non-Latin text, UHID keyboard and mouse with pointer lock, shell, drop-push, and 160 MiB transfers both ways (25–32 MiB/s, server memory under 100 MB).

**H.265 verified in Google Chrome 159 on Linux** (Intel Arc, VA-API; Chrome decodes HEVC in hardware only and needs no flags there) against the same Pixel 8a: the `hvcC` record and length-prefixed frames decode from the hardware encoder at fit-to-window and full 1080x2400 size and from the software encoder, across a refresh and across a mid-stream size change (new VPS/SPS/PPS), with the picture following motion. A browser without an HEVC decoder (stock Chromium) falls back to H.264.

**Failure modes exercised by hand** (emulator unless noted): the adb daemon killed under a running server (device list back in about 7 s); the device's transport reset with a stream, a shell and the files modal open; scrcpy-server killed and frozen; the server restarted under an open page and under an open login form; malformed, oversized and out-of-order requests on every HTTP route and WebSocket; uploads that are longer or shorter than announced, cancelled or cut off; browsing during an upload; 30 connect/disconnect cycles and a 10-minute stream with a shell and file listings alongside (server memory and descriptors flat); every video encoder, audio codec and audio source the Pixel 8a lists, sizes from 8 to 7680 px.

**Call audio, verified without Bluetooth** (a private PipeWire with a loopback standing in for the phone): a tone through the binding comes back bit-identical at the graph's rate; 200 stream and 50 connection open/close cycles; the PipeWire daemon killed and restarted under the server; `bun run loopback` (both wire forms, silence, the microphone changing hands, the phone's nodes replaced; CI runs it on every push); G.722 bit-exact with FFmpeg's encoder and decoder on a test signal; in Chrome 159 and Firefox 162 with fake microphones, the page's microphone reaches the call's side and the far end reaches the browser's audio output in G.722, mute silences the first only and stills the meter, another microphone can be chosen mid-call (and another speaker in Chrome), a second browser hears and can take the microphone; in Chrome, the answer and hang-up buttons against a call made by the emulator's modem. Delay through the loopback from one socket's microphone to another socket's far end: 85 to 96 ms at the start of a call, 68 to 70 ms after a calm minute and a half (109 ms with the fixed queue before); to the output of Chrome's audio context: 147 ms, 125 ms once settled (190 to 194 ms before). Ten minutes while the same server relayed a video stream and took 7 GB of uploads: 14 gaps of about 10 ms, at the same moments as in a path made of PipeWire's own tools on that graph, which ran without real-time priority.

**Call audio, verified on real calls** (Raspberry Pi 5, Pixel 8a, calls to voicemail, the server under its systemd unit): a test signal sent as the microphone arrived complete in a tap of what the phone sends up the call, from a scripted client and from Chrome with a file as its microphone; muting removed it; the far end arrived without gaps; the path worked again after a reboot of the host; with the shipped WirePlumber file nothing but the microphone goes up the call (without its last rule the far end came back at full level). From a client sending a sound to the phone's tap delivering it: 218 ms over the 25 tones of the last call (238 ms from the moment a tone began, since a frame is 20 ms long), which includes the tap's own delay; it was 296–299 ms with the fixed queue. In that call Chrome with a file as its microphone reached the tap in G.722, and the toolbar's hang-up button ended it.

**Still unverified**: Android below 14 and other vendors' builds; audible audio playback (Opus packets arrive, the worklet path was not listened to); a file dragged in from the OS; clipboard through real browser permission prompts; wireless `adb connect`. For call audio: a person talking and listening (one call was made by hand, before G.722 and the new queue, and "seemed to work fine"; every other check used test signals, so how G.722 sounds to a person is not established), echo with loudspeakers, incoming calls and the answer button on a real phone, calls longer than a voicemail greeting, VoIP apps, the delay from the far end to the browser on a real call, a link worse than a LAN, hosts other than Debian 13, and Firefox beyond a headless run of the stream view and the call buttons.

Run `bun run smoke --url http://127.0.0.1:8000` against a running server with a device attached after any change under `src/server/adb/` or `src/app/stream/`. It reuses the browser's own parsers on the server's real output, so it catches server/client disagreements unit tests cannot. Any emulator works: `sdkmanager "emulator" "platform-tools" "system-images;android-34;default;x86_64"`, `avdmanager create avd`, `emulator -no-window`.

## 7. How to extend

- **New device feature**: add the message/route shape to `src/common/*` first, then server under `src/server/adb/`, then UI. Validate inputs in `validate.ts`.
- **New scrcpy option**: `options.ts` (emit only when non-default), `StreamQuery` in `protocol.ts`, `DeviceStreamSettings` in `api.ts`, `query.ts` mapping, ConfigureModal field.
- **New scrcpy version**: bump `SCRCPY_VERSION`, replace `assets/scrcpy-server` and verify against the release's `SHA256SUMS.txt`, refresh `assets/scrcpy-server.LICENSE` and regenerate `THIRD_PARTY_LICENSES`, re-derive `SCRCPY_PROTOCOL.md` from upstream `control_msg.{h,c}` / `device_msg.{h,c}` / `Streamer.java`, re-run `tests/stream/control.test.ts` against the new `test_control_msg_serialize.c` vectors.
- **Deferred features and their triggers** are listed at the end of `V1_SCOPE.md`.

## 8. Releasing

1. Set `version` in `package.json` (the page and `/api/config` report it) and write `docs/releases/vX.Y.Z.md`: first line `# title`, the rest is the release body. Without that file the release gets GitHub's generated notes.
2. Rehearse: run the `Release` workflow by hand (`gh workflow run release.yml`). It does everything below except publish.
3. `git tag -a vX.Y.Z -m … && git push origin vX.Y.Z`.

`.github/workflows/release.yml` then runs the whole CI on the tagged commit, builds `webscrcpy-linux-x64` and `webscrcpy-linux-arm64` each on a runner of its own architecture and starts them, builds the image for both architectures and waits for the container to report healthy, and only then pushes `ghcr.io/iqlusi0n/webscrcpy` (`X.Y.Z`, `X.Y`, `latest`) and creates the GitHub release with the binaries, `SHA256SUMS`, `LICENSE` and `THIRD_PARTY_LICENSES`. A tag that does not match `package.json` fails before anything is built.

`THIRD_PARTY_LICENSES` is generated (`bun run scripts/third-party-licenses.ts`) from the installed runtime dependencies and `assets/scrcpy-server.LICENSE`; a test fails while it is stale, so a dependency cannot be added or bumped without it. All compile flags live in `scripts/build-binary.ts`, which `bun run build`, the Dockerfile and the release workflow share.
