/**
 * Browser ⇄ server WebSocket contracts. Pure module: browser + Bun.
 *
 * Every WebSocket endpoint lives under `/ws/<kind>`; the per-launch token cookie is required
 * on the upgrade (security.ts). Endpoints:
 *
 *   /ws/devices                      JSON text frames, DeviceListMessage (server → browser)
 *   /ws/stream?serial=…&…            binary frames, 1-byte channel prefix (see ChannelId)
 *   /ws/shell?serial=…               binary frames = raw pty bytes; text frames = ShellClientMessage
 *   /ws/files?serial=…               JSON text frames (FilesRequest/FilesResponse) + binary frames for data
 *   /ws/probe?serial=…               one JSON text frame (ProbeResult) then close
 *   /ws/call-audio                   CallAudioStatus text frames; binary frames carry call audio both ways
 */

import type { AudioCodec, AudioSource, VideoCodec } from "./scrcpy.ts";

// ---------------------------------------------------------------- stream channel mux

/** First byte of every binary frame on /ws/stream. */
export const ChannelId = {
  /** server→browser: [8B ptsAndFlags][4B size][data] — mirrors scrcpy's media packet */
  VIDEO: 0,
  /** server→browser: same framing as VIDEO */
  AUDIO: 1,
  /**
   * browser→server: raw scrcpy control message (control_msg.h), forwarded verbatim. Frames sent
   * before METADATA are queued (a few dozen) and flushed once the control socket is up.
   */
  CONTROL: 2,
  /** server→browser: raw bytes from the device side of the control socket; browser reassembles */
  DEVICE_MSG: 3,
  /** server→browser: UTF-8 JSON StreamMetadata, exactly once after sockets are up */
  METADATA: 4,
  /** server→browser: UTF-8 JSON SessionChange on rotation / resize */
  SESSION: 5,
} as const;
export type ChannelIdValue = (typeof ChannelId)[keyof typeof ChannelId];

export interface StreamMetadata {
  deviceName: string;
  videoCodec: VideoCodec;
  /** 'disabled' when the device could not capture audio; 'error' on config failure */
  audioCodec: AudioCodec | "disabled" | "error";
  width: number;
  height: number;
  /** encoder the server asked for, if any */
  videoEncoder?: string;
}

export interface SessionChange {
  width: number;
  height: number;
}

/** Query string for /ws/stream. All optional except serial. Server validates every field. */
export interface StreamQuery {
  serial: string;
  videoCodec?: VideoCodec;
  audioCodec?: AudioCodec;
  audioSource?: AudioSource;
  /** "true" | "false" */
  audio?: string;
  maxSize?: string;
  bitrate?: string;
  maxFps?: string;
  displayId?: string;
  videoEncoder?: string;
  /** scrcpy key[:type]=value,... */
  videoCodecOptions?: string;
}

/** WebSocket close codes on /ws/stream and other endpoints. */
export const WsClose = {
  NORMAL: 1000,
  GOING_AWAY: 1001,
  UNSUPPORTED: 4002,
  BAD_REQUEST: 4003,
  SESSION_FAILED: 4005,
  UNAUTHORIZED: 4401,
} as const;
export const WS_CLOSE_REASON_MAX_BYTES = 123;

// ---------------------------------------------------------------- device list

export type DeviceState = "device" | "offline" | "unauthorized" | "authorizing" | "connecting";
export type DeviceKind = "phone" | "tablet" | "tv";
export type ScreenState = "awake" | "asleep" | "unknown";

export interface DeviceDescriptor {
  serial: string;
  state: DeviceState;
  /** true when serial looks like host:port */
  isNetwork: boolean;
  manufacturer?: string;
  model?: string;
  /** ro.build.version.release */
  androidVersion?: string;
  sdk?: number;
  kind?: DeviceKind;
  screen: ScreenState;
  /** resolved for the requesting user */
  label?: string;
  /**
   * The device's own Bluetooth address ("AA:BB:CC:DD:EE:FF"), compared with CallAudioStatus.link.
   * Present only when the server offers call audio and the device tells its address.
   */
  bluetoothAddress?: string;
}

export type DeviceListMessage =
  | { type: "devices"; devices: DeviceDescriptor[] }
  | { type: "device"; device: DeviceDescriptor }
  | { type: "removed"; serial: string }
  | { type: "adb"; ok: boolean; message?: string };

// ---------------------------------------------------------------- probe

export interface ProbeResult {
  width: number;
  height: number;
  density: number;
  sdk: number;
  videoEncoders: string[];
  audioEncoders: string[];
}

// ---------------------------------------------------------------- shell

export type ShellClientMessage =
  | { type: "start"; cols: number; rows: number }
  | { type: "resize"; cols: number; rows: number };
export type ShellServerMessage = { type: "exit"; code: number };

// ---------------------------------------------------------------- files

export interface FileEntry {
  name: string;
  /** POSIX mode bits */
  mode: number;
  size: number;
  /** unix seconds */
  mtime: number;
  isDir: boolean;
  isLink: boolean;
  /** only on `list` entries that are symlinks: true when the link resolves to a directory */
  linkTargetIsDir?: boolean;
}

/** Text frames browser → server. `id` echoes back in every response for that request. */
export type FilesRequest =
  | { id: number; op: "list"; path: string }
  | { id: number; op: "stat"; path: string }
  | { id: number; op: "pull"; path: string }
  | { id: number; op: "push"; path: string; size: number }
  | { id: number; op: "cancel" };

/**
 * Text frames server → browser. For `pull`, data arrives as binary frames prefixed with the
 * u32 LE request id, then a `{done}` text frame. For `push`, the browser sends binary frames
 * prefixed with the u32 LE request id after `{ready}`, and ends with `{id, op:"push-end"}`.
 * `progress.bytes` counts bytes the server has already written to the device, so it is an ack:
 * the browser must keep the bytes it has sent but not yet seen acknowledged under
 * FILES_PUSH_WINDOW (the server fails the push if they exceed twice that). A final `progress`
 * equal to the file size precedes `done`. After a failed or cancelled transfer the server reopens
 * its `sync:` socket; the next request starts clean.
 */
export type FilesResponse =
  | { id: number; type: "list"; entries: FileEntry[] }
  | { id: number; type: "stat"; entry: FileEntry }
  | { id: number; type: "ready" }
  | { id: number; type: "progress"; bytes: number }
  | { id: number; type: "done" }
  | { id: number; type: "error"; message: string };
export type FilesPushEnd = { id: number; op: "push-end" };
export const FILES_BINARY_PREFIX = 4;
export const FILES_CHUNK_SIZE = 64 * 1024;
/** Upload flow-control window: bytes sent but not yet acknowledged by a `progress` message. */
export const FILES_PUSH_WINDOW = 4 * 1024 * 1024;

// ---------------------------------------------------------------- call audio

/**
 * /ws/call-audio exists only when the server runs with CALL_AUDIO=1 (ConfigResponse.callAudio).
 * The host is the phone's Bluetooth hands-free headset and this socket is the headset's
 * microphone and earpiece. It belongs to the host's link, not to a device stream. Which phone
 * the link belongs to is often known only while a call's audio is up (`link`), so the page
 * offers call audio on every device that has a `bluetoothAddress`, except while `link` names
 * another one.
 *
 * Every socket gets a CallAudioStatus on open and on every change. Audio flows only between
 * `join` and `leave`: the far end arrives as binary frames, and the binary frames this socket
 * sends are the microphone. One socket talks at a time: the first joined socket to send a
 * frame holds the microphone until it leaves, closes, or another joined socket sends `take`;
 * frames from the others are dropped. Sending nothing is how to mute; the call hears silence
 * meanwhile.
 *
 * A binary frame is one CallAudioFrame byte, then mono audio at CALL_AUDIO_RATE: S16LE samples
 * (PCM), or G.722 at 64 kbit/s (common/g722.ts), a quarter of the size. `join` names the form
 * the far end is sent in; the microphone may come in either, frame by frame. G.722 carries state
 * from byte to byte: each direction starts from a fresh coder at every `join`, and the sender of
 * a direction packs exactly the frames it sends, in order.
 */
export const CALL_AUDIO_RATE = 16000;
/** The microphone is sent in frames of this many samples (20 ms). The far end comes as it arrives. */
export const CALL_AUDIO_FRAME_SAMPLES = 320;
/** The server drops a microphone frame longer than this many samples. */
export const CALL_AUDIO_MAX_FRAME_SAMPLES = 1920;
export const CallAudioFrame = { PCM: 0, G722: 1 } as const;
export type CallAudioCodec = "pcm" | "g722";

export interface CallAudioStatus {
  type: "status";
  /** false while the host's audio service cannot be used; `message` says why */
  available: boolean;
  message?: string;
  /**
   * Bluetooth address of the phone on the hands-free link, or null while the host's audio service
   * shows none: a phone that negotiates the call's codec appears there only once a call's audio is up.
   */
  link: string | null;
  /** the link is carrying a call's audio right now */
  call: boolean;
  /** who holds the microphone: nobody, this socket, or another one */
  microphone: "free" | "yours" | "taken";
}

export type CallAudioClientMessage =
  /** `codec`: how to send the far end; S16LE when left out */
  | { type: "join"; codec?: CallAudioCodec }
  | { type: "leave" }
  /** become the one who talks, whoever holds the microphone now; only while joined */
  | { type: "take" };
