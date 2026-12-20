# Plan: call audio

**Status: decisions in section 4 are made; being built on branch `feature/call-audio`.**

Use the browser's microphone and speakers for the phone's calls: the host becomes the phone's Bluetooth hands-free headset, and webscrcpy carries the call audio between that link and the page. Dialling and answering stay on the mirrored screen.

## 1. What is already known

From the spike on a Raspberry Pi 5 (built-in Bluetooth) and a Pixel 8a, with PipeWire 1.4.2 and WirePlumber 0.5.8:

- The phone accepted the Pi as a hands-free headset and negotiated the LC3 super-wideband codec.
- The far end's voice was recorded cleanly in five calls; a test signal played into the call arrived intact in a tap taken on the phone of what it sends up the call.
- A webscrcpy stream kept running during a call.
- With WirePlumber's `bluez5.auto-connect` the link was back 15 s after a reboot. Without it, it did not return.
- The headset's audio nodes exist only while a call's audio is up (about 1 s after dialling until hang-up).
- A click was heard in the far-end audio when a playback stream started or stopped, in two of three calls.

From a probe on a desktop (Bun 1.4.2, libpipewire 1.4.2):

- `bun:ffi` loads the host's `libpipewire-0.3.so.0`, connects to the daemon, receives registry events through a JavaScript callback and pumps PipeWire's loop from the JavaScript thread, then shuts down cleanly.
- The functions this needs (`pw_stream_*`, `pw_loop_iterate`, `pw_core_get_registry`, `pw_registry_add_listener`) are exported symbols in 1.4.2. The helpers that build the audio-format parameter are header-only and are not.

Not known: calls longer than 55 s, incoming calls, VoIP apps, end-to-end delay, behaviour under the service user, Firefox, and whether a human finds the audio acceptable.

## 2. Scope

In:

- Two-way call audio between one browser tab and the phone paired with the host, 16 kHz mono.
- A toolbar toggle that appears only on the device whose Bluetooth address matches the connected hands-free link, and a mute button beside it.
- Linux hosts with PipeWire 1.4 or newer.

Out, for the first version:

- Everything in section 8 (call control, caller display, and the rest).
- Access protection of its own (decision 3).
- Opus on the wire, WebRTC, several talkers at once.
- The container image (it cannot reach the host's Bluetooth or PipeWire without extra mounts).
- Acting as a microphone for apps that record outside a call; Android does not route those to a headset.

## 3. Design

```mermaid
flowchart LR
  subgraph Browser
    M[Mic capture worklet] --> W1[WebSocket /ws/call-audio]
    W1 --> P[Ring-buffer player worklet]
  end
  subgraph "webscrcpy (one process)"
    S[Server: auth, routing, one-talker rule] <-->|function calls: PCM frames + status| H[callaudio binding: bun:ffi + libpipewire]
  end
  subgraph Host
    PW[PipeWire + WirePlumber, hands-free role] <-->|Bluetooth| Phone
  end
  W1 <--> S
  H <-->|two pw_stream objects| PW
```

### 3.1 The PipeWire binding

One file, `src/server/callaudio/pipewire.ts`, inside the server process. It is the only code that imports `bun:ffi`.

- It loads `libpipewire-0.3.so.0` from the host when the feature is enabled, never at start-up otherwise. If the library, a required symbol or the daemon is missing, it says why and the feature reports "not available"; the rest of the server is unaffected.
- It watches PipeWire's registry for the hands-free link's two nodes, opens one capture and one playback stream on them when they appear, and closes them when they go.
- It pumps PipeWire's loop from the server's JavaScript thread on a short timer (`pw_loop_iterate` with no wait). The streams are opened without the real-time flag, so their callbacks run inside that pump: no callback crosses a thread and Bun's experimental thread-safe callbacks are not used. This is what the desktop probe did.
- The timer runs only while the hands-free link is up; an idle server does no extra work.

What one process costs, compared with a helper:

- A wrong pointer in FFI code is a segfault, and here it takes down every stream, shell and file transfer, not only the call. systemd restarts the server; open sessions are lost.
- Audio shares a thread with video relaying, file transfers and garbage collection. A long pause on that thread is a gap in the call.

Milestone 1 measures both. If it shows gaps that tuning does not remove, the order of fallbacks is: a Worker thread in the same process (unverified: FFI in a Worker inside a compiled binary), then a helper process. The binding's interface (frames in, frames out, status events) is the same in all three, so server and browser code do not change.

### 3.2 Server

New module `src/server/callaudio/`, registered next to the adb module through `AppRouter`/`AppServices`:

- `pipewire.ts` is the binding from 3.1; `session.ts` owns its lifetime, reconnects with backoff when the PipeWire daemon goes away, and exposes frames and state.
- `routes.ts` adds `/ws/call-audio` and a `callAudio` field to `GET /api/config`.
- Access: the feature is off unless switched on with `CALL_AUDIO=1`; off, the endpoint does not exist and the page shows no toggle. On, the endpoint is gated like every other WebSocket (token, Origin and Host checks, and a session when a password is set). It has no protection of its own yet: on a server without a password, anyone who can open the page can listen to and talk into a call.
- The server pairs a device with the link by Bluetooth address: the node names carry the phone's address, and `settings get secure bluetooth_address` over adb returned it on the test phone. If a device does not report its address, the toggle is offered on no device and Settings says why.
- One talker: the first socket to send microphone frames holds the microphone until it closes; other sockets on the same device can listen.

### 3.3 Wire protocol

A new endpoint, not a new channel on `/ws/stream`, because the Bluetooth link belongs to the host and outlives any one stream.

- Binary frames: one kind byte, then 16 kHz mono signed 16-bit PCM in 20 ms frames (640 bytes). About 256 kbit/s each way.
- Text frames: JSON status (`link` up or down, `call` idle or active, who holds the microphone, error text).
- Types go in `src/common/protocol.ts` first, as for every other endpoint.

### 3.4 Browser

`src/app/stream/callAudio.ts` plus a second worklet file served from `dist/public` (the Content-Security-Policy allows no blob or inline scripts).

- `getUserMedia` with echo cancellation, noise suppression and automatic gain; a 16 kHz `AudioContext` so the browser does the resampling.
- The far end plays through a ring-buffer worklet like the existing audio player.
- The toggle asks for the microphone only when clicked, and shows clearly while the microphone is live.

### 3.5 Host setup (documented, not automated)

- Packages: `pipewire`, `wireplumber`, `libspa-0.2-bluetooth`.
- A WirePlumber config shipped in `contrib/`: hands-free role only, seat monitoring off for headless hosts, auto-connect on.
- PipeWire must run in a session the service user can reach. Proposal: enable lingering for the service user and give the unit that user's `XDG_RUNTIME_DIR`. To be proven in milestone 4; the spike ran PipeWire under a separate throwaway user.
- Pairing is done once by hand with `bluetoothctl`.

## 4. Decisions

1. **`bun:ffi` is allowed.** `DESIGN_DECISIONS.md` D3 says "no native addons, ever" and rules out `.node` binaries; that stays. The exception to record: FFI is allowed in `src/server/callaudio/pipewire.ts` only, only against a library already on the host, and the feature must degrade to "not available" without it. Bun's documentation says of it: "bun:ffi is experimental, with known bugs and limitations. Do not rely on it in production."
2. **One process.** The binding runs inside the server (3.1), with the fallbacks named there if milestone 1 fails.
3. **Access protection is deferred.** The feature is opt-in (`CALL_AUDIO=1`) and then as open as the rest of the server (3.2). Requiring a password for it is a later step.
4. **Minimum PipeWire 1.4.** Debian 13 ships 1.4.2; other distributions are unchecked. Older versions are refused with a message.
5. **First version is audio plus a mute button**, with call control left to the mirrored screen. Section 8 lists what could follow.

## 5. Milestones

Each ends with something that can be checked; later ones do not start until the earlier check passes.

| # | Work | Check |
|---|---|---|
| 0 | Record the decisions above in `DESIGN_DECISIONS.md` and `ARCHITECTURE.md`. | Reviewed and merged into this branch. |
| 1 | The binding on a desktop, no Bluetooth: format parameter built by hand, capture and playback streams, timer-driven loop pump. | A tone played into a PipeWire loopback comes back bit-identical; 10 minutes with zero dropouts while the same process relays a video stream and a 100 MB file transfer; 200 open/close cycles without a crash; unit tests for the format bytes. This is the go/no-go for FFI in one process. |
| 2 | Server endpoint, protocol types, `callAudio` in `/api/config`, device matching. | A scripted client exchanges audio through the loopback; restarting the PipeWire daemon mid-stream is survived and reported; the endpoint is absent without `CALL_AUDIO=1`. |
| 3 | Browser: toggle, mute, capture worklet, playback, status. | Round trip in headless Chromium with a fake microphone; the same by hand in Firefox. |
| 4 | Real host: PipeWire under the service user, shipped WirePlumber config, real calls. | A call with the test signal verified by the phone-side tap used in the spike; reboot recovery; measured delay; the start/stop click understood. Needs a second phone for calls longer than a voicemail prompt. |
| 5 | README and architecture docs, an optional smoke step that is skipped when the feature is unavailable, release notes. | `bun run check`, build, smoke on the emulator unchanged; CI green. |

CI can cover milestones 1 and 2 if the workflow installs PipeWire and runs it without hardware; whether to do that is part of milestone 1. Nothing with Bluetooth can run in CI.

## 6. Risks

| Risk | Handling |
|---|---|
| Bun's FFI is experimental, and a crash in it takes the whole server down | Confined to one file that loads only when the feature is enabled; milestone 1 is a hard gate; the binding's interface lets it move to a Worker or a helper process without touching server or browser. |
| Audio gaps when the server's thread is busy | Measured in milestone 1 under video and file-transfer load; same fallbacks. |
| Struct offsets typed by hand | One file, covered by a loopback self-test when the feature is enabled; refuse unknown PipeWire versions unless overridden. |
| Echo when using loudspeakers | Browser echo cancellation requested; verified in milestone 3; headphones documented as the fallback. |
| Privacy | Opt-in on the server; microphone only on click; visible live indicator; mute; one talker. No password requirement yet (decision 3). |
| Firefox | The whole app is untested there; milestone 3 includes it. |
| Calls are silently routed to the host | While the link is up the phone sends every call to it. The setup guide must say so, and Settings must show the link state. |

## 7. Leftovers from the spike

On the test Pi: the PipeWire packages, a `btspike` user with the working WirePlumber config, and the pairing. The hands-free role is switched off there (no PipeWire session), so calls stay on the phone. Milestone 4 replaces the `btspike` user; if the feature is dropped, these are removed.

## 8. After the first version

None of this is tested or designed; it is the list "audio only" leaves out.

| Addition | What it needs |
|---|---|
| A password requirement for call audio | Refuse to enable the feature while no password is set. |
| Answer, reject, hang up, dial, keypad tones | The hands-free link carries these commands. PipeWire 1.4 exposes them on a D-Bus telephony interface, so the server needs a D-Bus client. |
| Incoming-call banner with the caller's number, call state (ringing, active, held) | The same D-Bus interface, plus a status channel to every open page, not only the one with the toggle on. |
| Phone signal and battery in the page | Reported over the same link; adb already gives battery. |
| Opus on the wire | Cuts about 256 kbit/s each way to about 24; matters only off the LAN. |
| VoIP apps (WhatsApp, Signal) | Nothing to build if Android routes them to the headset like a normal call; unknown until tried. |
| Several phones on one host | One hands-free link per phone and a way to tell them apart; untested whether one adapter holds two. |
