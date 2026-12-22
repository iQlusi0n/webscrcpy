/**
 * Device smoke test. Drives a RUNNING webscrcpy server through its public HTTP/WS API against a
 * real device or emulator and checks every device-facing path end to end: device tracking, probe,
 * stream framing (with the browser's own config/Annex-B parsers run on real encoder output),
 * control injection (app start, keys, multi-touch, tap, clipboard ack, rotation), teardown on the
 * device, concurrent and aborted sessions, audio, every codec the device offers, the pty shell,
 * the file channel, power control, the call state and, where the server offers it, call audio.
 *
 *   bun run smoke [--url http://127.0.0.1:8000] [--serial S] [--password P]
 *                 [--codecs h264,h265] [--skip rotate,power]
 *
 * It opens Settings on the device, taps the first list entry and rotates the display; it leaves the
 * device on the home screen. Exit code 1 when any step fails.
 */
import { randomBytes } from "node:crypto";
import type {
  CallStateResponse,
  ConfigResponse,
  DeleteFilesResponse,
  LoginResponse,
  ScreenStateResponse,
} from "@common/api.ts";
import {
  type CallAudioStatus,
  ChannelId,
  type DeviceDescriptor,
  type DeviceListMessage,
  FILES_BINARY_PREFIX,
  FILES_CHUNK_SIZE,
  type FileEntry,
  type FilesResponse,
  type ProbeResult,
  type SessionChange,
  type ShellServerMessage,
  type StreamMetadata,
} from "@common/protocol.ts";
import { KeyAction, MotionAction, type VideoCodec } from "@common/scrcpy.ts";
import { VIDEO_CODECS } from "@common/validate.ts";
import {
  annexBToLengthPrefixed,
  buildConfigFromPacket,
  encoderMatchesCodec,
  isConfiglessCodec,
} from "../src/app/stream/codec.ts";
import { injectKeycode, injectTouch, rotateDevice, setClipboard, startApp } from "../src/app/stream/control.ts";
import {
  type DeviceMessage,
  DeviceMessageReassembler,
  type MediaPacket,
  parseMediaPacket,
} from "../src/app/stream/demuxer.ts";
import { AndroidKey } from "../src/app/stream/input/keycodes.ts";

const SETTINGS_PACKAGE = "com.android.settings";
const SMOKE_FILE = "/sdcard/Download/.webscrcpy-smoke.bin";
const SMOKE_FILE_BYTES = 300 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

// ---------------------------------------------------------------- arguments

interface Args {
  url: string;
  serial?: string;
  password?: string;
  codecs?: VideoCodec[];
  skip: Record<string, true>;
}

function parseArgs(argv: readonly string[]): Args {
  const args: Args = { url: "http://127.0.0.1:8000", skip: {} };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`missing value for ${flag}`);
    if (flag === "--url") args.url = value;
    else if (flag === "--serial") args.serial = value;
    else if (flag === "--password") args.password = value;
    else if (flag === "--skip") for (const name of value.split(",")) args.skip[name] = true;
    else if (flag === "--codecs") {
      args.codecs = value.split(",").map((name) => {
        const codec = VIDEO_CODECS.find((c) => c === name);
        if (codec === undefined) throw new Error(`unknown codec ${name}`);
        return codec;
      });
    } else throw new Error(`unknown flag ${flag}`);
  }
  return args;
}

// ---------------------------------------------------------------- plumbing

/**
 * Bun's WebSocket accepts request headers (needed for the token cookie); the DOM lib's constructor
 * type, which wins in this tsconfig, does not know that.
 */
type HeaderWebSocket = new (url: URL, options: { headers: Record<string, string> }) => WebSocket;
const BunWebSocket = WebSocket as unknown as HeaderWebSocket;

interface CloseEvent {
  kind: "close";
  code: number;
  reason: string;
}

/** Append-only event list with an awaitable search, shared by every socket in this script. */
class EventLog<E extends { kind: string }> {
  readonly events: (E | CloseEvent)[] = [];
  private readonly wakers = new Set<() => void>();

  emit(event: E | CloseEvent): void {
    this.events.push(event);
    for (const wake of [...this.wakers]) wake();
  }

  /** Resolves with the first event at or after `from` that passes `guard`; rejects on close or timeout. */
  async until<T extends E | CloseEvent>(
    what: string,
    ms: number,
    guard: (event: E | CloseEvent) => event is T,
    from = this.events.length,
  ): Promise<T> {
    const deadline = Date.now() + ms;
    let index = from;
    for (;;) {
      for (; index < this.events.length; index++) {
        const event = this.events[index];
        if (event === undefined) continue;
        if (guard(event)) return event;
        if (event.kind === "close") {
          const close = event as CloseEvent;
          throw new Error(`socket closed (${close.code} ${close.reason}) while waiting for ${what}`);
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
      const { promise, resolve } = Promise.withResolvers<void>();
      const wake = (): void => {
        clearTimeout(timer);
        this.wakers.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, remaining);
      this.wakers.add(wake);
      await promise;
    }
  }
}

class Client {
  private readonly cookies: Record<string, string> = {};

  constructor(readonly base: URL) {}

  private get cookieHeader(): string {
    return Object.entries(this.cookies)
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }

  private absorbCookies(res: Response): void {
    for (const line of res.headers.getSetCookie()) {
      const pair = line.split(";")[0] ?? "";
      const eq = pair.indexOf("=");
      if (eq > 0) this.cookies[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
  }

  /** Loads the document once so the server hands out the per-launch token cookie. */
  async init(): Promise<void> {
    this.absorbCookies(await fetch(new URL("/", this.base)));
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(new URL(path, this.base), {
      method,
      headers: { Cookie: this.cookieHeader, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    this.absorbCookies(res);
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 200)}`);
    return JSON.parse(text) as T;
  }

  /** Opens a WebSocket and resolves once it is open; rejects if the upgrade is refused. */
  socket(path: string, params: Record<string, string>): Promise<WebSocket> {
    const url = new URL(path, this.base);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const { promise, resolve, reject } = Promise.withResolvers<WebSocket>();
    const ws = new BunWebSocket(url, { headers: { Cookie: this.cookieHeader } });
    ws.binaryType = "arraybuffer";
    ws.addEventListener("open", () => resolve(ws), { once: true });
    ws.addEventListener("close", (e) => reject(new Error(`${path} refused (${e.code} ${e.reason})`)), { once: true });
    return promise;
  }
}

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

/** Narrows a value produced by an earlier step; a missing one means that step failed. */
function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`skipped: no ${what} (an earlier step failed)`);
  return value;
}

// ---------------------------------------------------------------- /ws/stream

type StreamEvent =
  | { kind: "metadata"; meta: StreamMetadata }
  | { kind: "session"; session: SessionChange }
  | { kind: "video"; packet: MediaPacket }
  | { kind: "audio"; packet: MediaPacket }
  | { kind: "device"; message: DeviceMessage };
type AnyStreamEvent = StreamEvent | CloseEvent;
type MetadataEvent = Extract<StreamEvent, { kind: "metadata" }>;
type SessionEvent = Extract<StreamEvent, { kind: "session" }>;
type VideoEvent = Extract<StreamEvent, { kind: "video" }>;
type AudioEvent = Extract<StreamEvent, { kind: "audio" }>;
type DeviceEvent = Extract<StreamEvent, { kind: "device" }>;

class StreamSession {
  readonly log = new EventLog<StreamEvent>();
  private readonly reassembler = new DeviceMessageReassembler();

  constructor(readonly ws: WebSocket) {
    ws.addEventListener("close", (e) => this.log.emit({ kind: "close", code: e.code, reason: e.reason }));
    ws.addEventListener("message", (e) => {
      if (!(e.data instanceof ArrayBuffer)) return;
      const frame = new Uint8Array(e.data);
      const payload = frame.subarray(1);
      switch (frame[0]) {
        case ChannelId.VIDEO:
        case ChannelId.AUDIO: {
          const packet = parseMediaPacket(payload);
          if (packet === null || packet.data.length !== payload.length - 12) {
            throw new Error(`malformed media frame on channel ${frame[0]} (${payload.length} bytes)`);
          }
          this.log.emit({ kind: frame[0] === ChannelId.VIDEO ? "video" : "audio", packet });
          break;
        }
        case ChannelId.METADATA:
          this.log.emit({ kind: "metadata", meta: JSON.parse(decoder.decode(payload)) as StreamMetadata });
          break;
        case ChannelId.SESSION:
          this.log.emit({ kind: "session", session: JSON.parse(decoder.decode(payload)) as SessionChange });
          break;
        case ChannelId.DEVICE_MSG:
          for (const message of this.reassembler.push(payload)) this.log.emit({ kind: "device", message });
          break;
        default:
          throw new Error(`unknown channel ${frame[0]}`);
      }
    });
  }

  control(message: Uint8Array): void {
    const frame = new Uint8Array(message.length + 1);
    frame[0] = ChannelId.CONTROL;
    frame.set(message, 1);
    this.ws.send(frame);
  }

  key(keycode: number): void {
    this.control(injectKeycode(KeyAction.DOWN, keycode, 0, 0));
    this.control(injectKeycode(KeyAction.UP, keycode, 0, 0));
  }

  metadata(ms: number): Promise<MetadataEvent> {
    return this.log.until("METADATA", ms, (e): e is MetadataEvent => e.kind === "metadata", 0);
  }

  keyframe(ms: number, from?: number): Promise<VideoEvent> {
    return this.log.until("a keyframe", ms, (e): e is VideoEvent => e.kind === "video" && e.packet.isKeyframe, from);
  }

  config(ms: number, from?: number): Promise<VideoEvent> {
    return this.log.until(
      "a video config packet",
      ms,
      (e): e is VideoEvent => e.kind === "video" && e.packet.isConfig,
      from,
    );
  }
}

async function openStream(client: Client, params: Record<string, string>): Promise<StreamSession> {
  return new StreamSession(await client.socket("/ws/stream", params));
}

/** Runs the browser's decoder-config builder and Annex-B reframing on real encoder output. */
function checkDecodable(codec: VideoCodec, meta: StreamMetadata, config: MediaPacket | undefined, key: MediaPacket) {
  if (isConfiglessCodec(codec)) return `${codec} ${meta.width}x${meta.height} keyframe ${key.data.length} B`;
  const built = buildConfigFromPacket(codec, need(config, "config packet").data, meta.width, meta.height);
  if (built === null) throw new Error(`${codec}: the browser config builder rejected the device's config packet`);
  if (codec === "h264" || codec === "h265") {
    const framed = annexBToLengthPrefixed(key.data);
    const view = new DataView(framed.buffer, framed.byteOffset, framed.byteLength);
    let offset = 0;
    let nalus = 0;
    while (offset + 4 <= framed.length) {
      const length = view.getUint32(offset);
      if (length === 0) throw new Error(`${codec}: zero-length NAL after reframing at ${offset}`);
      offset += 4 + length;
      nalus++;
    }
    if (offset !== framed.length || nalus === 0) {
      throw new Error(`${codec}: reframed keyframe does not tile (${offset}/${framed.length}, ${nalus} NALs)`);
    }
  }
  return `${built.config.codec} ${built.config.codedWidth}x${built.config.codedHeight} keyframe ${key.data.length} B`;
}

// ---------------------------------------------------------------- /ws/shell

type ShellEvent = { kind: "output" } | { kind: "exit"; code: number };
type ShellExit = Extract<ShellEvent, { kind: "exit" }>;

class Shell {
  readonly log = new EventLog<ShellEvent>();
  text = "";

  constructor(readonly ws: WebSocket) {
    ws.addEventListener("close", (e) => this.log.emit({ kind: "close", code: e.code, reason: e.reason }));
    ws.addEventListener("message", (e) => {
      if (typeof e.data === "string") {
        const message = JSON.parse(e.data) as ShellServerMessage;
        this.log.emit({ kind: "exit", code: message.code });
      } else if (e.data instanceof ArrayBuffer) {
        this.text += decoder.decode(e.data, { stream: true });
        this.log.emit({ kind: "output" });
      }
    });
    ws.send(JSON.stringify({ type: "start", cols: 200, rows: 50 }));
  }

  /** Runs one command line and returns everything it printed (the pty echo included). */
  async run(command: string, ms = 15_000): Promise<string> {
    const marker = `__WSC_${randomBytes(4).toString("hex")}__`;
    const start = this.text.length;
    const pattern = new RegExp(`${marker}(\\d+)`);
    this.ws.send(encoder.encode(`${command}; echo ${marker}$?\n`));
    await this.log.until(
      `\`${command}\` to finish`,
      ms,
      (e): e is ShellEvent => e.kind === "output" && pattern.test(this.text.slice(start)),
      0,
    );
    const output = this.text.slice(start);
    return output.slice(0, output.search(pattern));
  }
}

/**
 * Focused window of the first display that has one. While a stream is open scrcpy's mirroring
 * virtual display is listed too, with `mCurrentFocus=null`, so "the first line" is not enough.
 */
async function currentFocus(shell: Shell): Promise<string> {
  const output = await shell.run("dumpsys window | grep 'mCurrentFocus=Window' | head -1");
  // anchored to a line start, so the pty's echo of the command above can never match
  return /^\s*mCurrentFocus=Window\{[^}\r\n]*\}/m.exec(output)?.[0].trim() ?? "";
}

/** Polls the focused window until `accept` passes; returns it, or throws with the last value seen. */
async function waitForFocus(shell: Shell, what: string, accept: (focus: string) => boolean): Promise<string> {
  let focus = "";
  for (let attempt = 0; attempt < 16; attempt++) {
    focus = await currentFocus(shell);
    if (accept(focus)) return focus;
    await sleep(500);
  }
  throw new Error(`${what}; focused window is still "${focus}"`);
}

/**
 * Centre of a list entry in the middle of the screen, in display pixels. Finding one also proves
 * the list is drawn: a window is focused before it takes touches, and a touch sent in between is
 * dropped without a trace.
 */
async function listEntry(shell: Shell, displayHeight: number): Promise<{ x: number; y: number }> {
  // `uiautomator dump` crashes now and then on its own (seen on the Android 14 emulator): retry
  for (let attempt = 0; attempt < 4; attempt++) {
    const dump = await shell.run(
      "uiautomator dump /sdcard/.webscrcpy-ui.xml >/dev/null 2>&1; " +
        'grep -o \'resource-id="android:id/title"[^>]*bounds="[^"]*"\' /sdcard/.webscrcpy-ui.xml | head -8; ' +
        "rm -f /sdcard/.webscrcpy-ui.xml",
      30_000,
    );
    const entry = [...dump.matchAll(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/g)]
      .map((m) => ({ x: (Number(m[1]) + Number(m[3])) / 2, y: (Number(m[2]) + Number(m[4])) / 2 }))
      .find((p) => p.y > displayHeight * 0.2 && p.y < displayHeight * 0.85);
    if (entry !== undefined) return entry;
  }
  throw new Error("uiautomator found no list entry to tap in Settings");
}

// ---------------------------------------------------------------- /ws/files

type FilesEvent = { kind: "json"; message: FilesResponse } | { kind: "data"; id: number; chunk: Uint8Array };
type FilesJson = Extract<FilesEvent, { kind: "json" }>;

class Files {
  readonly log = new EventLog<FilesEvent>();
  private nextId = 1;

  constructor(readonly ws: WebSocket) {
    ws.addEventListener("close", (e) => this.log.emit({ kind: "close", code: e.code, reason: e.reason }));
    ws.addEventListener("message", (e) => {
      if (typeof e.data === "string") {
        this.log.emit({ kind: "json", message: JSON.parse(e.data) as FilesResponse });
      } else if (e.data instanceof ArrayBuffer) {
        const id = new DataView(e.data).getUint32(0, true);
        this.log.emit({ kind: "data", id, chunk: new Uint8Array(e.data, FILES_BINARY_PREFIX) });
      }
    });
  }

  private begin(request: Record<string, unknown>): { id: number; from: number } {
    const id = this.nextId++;
    const from = this.log.events.length;
    this.ws.send(JSON.stringify({ id, ...request }));
    return { id, from };
  }

  /** Waits for a response of `type` to request `id`; a server `error` for that id rejects. */
  private async expect<T extends FilesResponse["type"]>(id: number, type: T, from: number, ms = 20_000) {
    const event = await this.log.until(
      `files ${type} #${id}`,
      ms,
      (e): e is FilesJson =>
        e.kind === "json" && e.message.id === id && (e.message.type === type || e.message.type === "error"),
      from,
    );
    if (event.message.type === "error") throw new Error(`files #${id}: ${event.message.message}`);
    return event.message as Extract<FilesResponse, { type: T }>;
  }

  async list(path: string): Promise<FileEntry[]> {
    const { id, from } = this.begin({ op: "list", path });
    return (await this.expect(id, "list", from)).entries;
  }

  async stat(path: string): Promise<FileEntry> {
    const { id, from } = this.begin({ op: "stat", path });
    return (await this.expect(id, "stat", from)).entry;
  }

  async push(path: string, data: Uint8Array): Promise<number> {
    const { id, from } = this.begin({ op: "push", path, size: data.length });
    await this.expect(id, "ready", from);
    for (let offset = 0; offset < data.length; offset += FILES_CHUNK_SIZE) {
      const chunk = data.subarray(offset, offset + FILES_CHUNK_SIZE);
      const frame = new Uint8Array(FILES_BINARY_PREFIX + chunk.length);
      new DataView(frame.buffer).setUint32(0, id, true);
      frame.set(chunk, FILES_BINARY_PREFIX);
      this.ws.send(frame);
    }
    this.ws.send(JSON.stringify({ id, op: "push-end" }));
    await this.expect(id, "done", from);
    let acked = 0;
    for (const event of this.log.events.slice(from)) {
      if (event.kind === "json" && event.message.id === id && event.message.type === "progress") {
        acked = Math.max(acked, event.message.bytes);
      }
    }
    return acked;
  }

  async pull(path: string): Promise<Uint8Array> {
    const { id, from } = this.begin({ op: "pull", path });
    await this.expect(id, "done", from);
    const chunks: Uint8Array[] = [];
    for (const event of this.log.events.slice(from))
      if (event.kind === "data" && event.id === id) chunks.push(event.chunk);
    const out = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }
}

// ---------------------------------------------------------------- steps

interface StepResult {
  name: string;
  ok: boolean;
  detail: string;
  ms: number;
}

const results: StepResult[] = [];

/** Thrown by a step that must not run on this device; reported as skipped, not as passed or failed. */
class SkipStep extends Error {}

async function step(name: string, skip: Record<string, true>, run: () => Promise<string>): Promise<void> {
  if (skip[name]) {
    console.log(`- ${name.padEnd(11)} skipped`);
    return;
  }
  const started = performance.now();
  let ok = true;
  let detail: string;
  try {
    detail = await run();
  } catch (error) {
    if (error instanceof SkipStep) {
      console.log(`- ${name.padEnd(11)} skipped: ${error.message}`);
      return;
    }
    ok = false;
    detail = error instanceof Error ? error.message : String(error);
  }
  const ms = Math.round(performance.now() - started);
  results.push({ name, ok, detail, ms });
  console.log(`${ok ? "✓" : "✗"} ${name.padEnd(11)} ${String(ms).padStart(6)} ms  ${detail}`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const client = new Client(new URL(args.url));
  await client.init();

  let device: DeviceDescriptor | undefined;
  let probe: ProbeResult | undefined;
  let admin: Shell | undefined;
  let stream: StreamSession | undefined;
  let meta: StreamMetadata | undefined;
  const serverProcesses = (shell: Shell) => shell.run("ps -A -o ARGS | grep -c 'genymobile[.]scrcpy'");

  await step("config", args.skip, async () => {
    let config = await client.request<ConfigResponse>("GET", "/api/config");
    if (config.auth.mode === "password" && !config.auth.loggedIn) {
      const login = await client.request<LoginResponse>("POST", "/api/auth/login", {
        password: need(args.password, "--password (the server requires a login)"),
      });
      if (!login.ok) throw new Error(`login refused: ${login.reason}`);
      config = await client.request<ConfigResponse>("GET", "/api/config");
    }
    if (!config.adb.ok) throw new Error(`adb unavailable: ${config.adb.message}`);
    return `webscrcpy ${config.version}, scrcpy ${config.scrcpyVersion}, adb ${config.adb.version}, auth ${config.auth.mode}`;
  });

  await step("devices", args.skip, async () => {
    type ListEvent = { kind: "list"; message: DeviceListMessage };
    const log = new EventLog<ListEvent>();
    const ws = await client.socket("/ws/devices", {});
    ws.addEventListener("message", (e) => {
      if (typeof e.data === "string") log.emit({ kind: "list", message: JSON.parse(e.data) as DeviceListMessage });
    });
    const known: Record<string, DeviceDescriptor> = {};
    const ready = (e: ListEvent | CloseEvent): e is ListEvent => {
      if (e.kind !== "list") return false;
      if (e.message.type === "devices") for (const d of e.message.devices) known[d.serial] = d;
      if (e.message.type === "device") known[e.message.device.serial] = e.message.device;
      const online = Object.values(known).filter((d) => d.state === "device" && d.sdk !== undefined);
      device = args.serial === undefined ? online[0] : online.find((d) => d.serial === args.serial);
      return device !== undefined;
    };
    try {
      await log.until("an online device with its properties", 20_000, ready, 0);
    } finally {
      ws.close();
    }
    const d = need(device, "device");
    const name = [d.manufacturer, d.model].filter(Boolean).join(" ");
    return `${d.serial}: ${name}, Android ${d.androidVersion} (sdk ${d.sdk}), ${d.kind}, screen ${d.screen}`;
  });

  await step("probe", args.skip, async () => {
    const serial = need(device, "device").serial;
    type ProbeEvent = { kind: "result"; result: ProbeResult };
    const log = new EventLog<ProbeEvent>();
    const ws = await client.socket("/ws/probe", { serial });
    ws.addEventListener("close", (e) => log.emit({ kind: "close", code: e.code, reason: e.reason }));
    ws.addEventListener("message", (e) => {
      if (typeof e.data === "string") log.emit({ kind: "result", result: JSON.parse(e.data) as ProbeResult });
    });
    probe = (await log.until("the probe result", 20_000, (e): e is ProbeEvent => e.kind === "result", 0)).result;
    if (probe.width <= 0 || probe.height <= 0) throw new Error(`bad display size ${probe.width}x${probe.height}`);
    if (probe.videoEncoders.length === 0) throw new Error("no video encoders reported");
    admin = new Shell(await client.socket("/ws/shell", { serial }));
    await admin.run("true");
    return `${probe.width}x${probe.height}@${probe.density}, ${probe.videoEncoders.length} video / ${probe.audioEncoders.length} audio encoders`;
  });

  const codecs = (): VideoCodec[] => {
    const offered = need(probe, "probe result").videoEncoders;
    return args.codecs ?? VIDEO_CODECS.filter((codec) => offered.some((name) => encoderMatchesCodec(name, codec)));
  };

  await step("stream", args.skip, async () => {
    const codec = codecs()[0] ?? "h264";
    stream = await openStream(client, { serial: need(device, "device").serial, videoCodec: codec, audio: "false" });
    meta = (await stream.metadata(30_000)).meta;
    if (stream.log.events[0]?.kind !== "metadata") throw new Error("METADATA was not the first frame");
    if (meta.videoCodec !== codec) throw new Error(`asked for ${codec}, session reports ${meta.videoCodec}`);
    const config = isConfiglessCodec(codec) ? undefined : (await stream.config(10_000, 0)).packet;
    const key = (await stream.keyframe(10_000, 0)).packet;
    const from = stream.log.events.length;
    stream.key(AndroidKey.HOME);
    await sleep(2000);
    const frames = stream.log.events.slice(from).filter((e) => e.kind === "video").length;
    return `${checkDecodable(codec, meta, config, key)}, ${frames} frames in 2 s after HOME`;
  });

  await step("control", args.skip, async () => {
    const s = need(stream, "stream");
    const shell = need(admin, "shell");
    // every step from here drives the UI; on a lock screen they would fail one by one with odd errors
    if ((await shell.run("dumpsys window | grep -m1 -i isKeyguardShowing")).includes("=true"))
      throw new Error("the device is on its lock screen: unlock it and run again");
    // "+" makes scrcpy force-stop it first: a Settings task left on a sub-page would send the
    // touch step's BACK to that page instead of the list
    s.control(startApp(`+${SETTINGS_PACKAGE}`));
    await waitForFocus(shell, "START_APP did not open Settings", (focus) => focus.includes(SETTINGS_PACKAGE));
    const text = `webscrcpy-smoke-${randomBytes(3).toString("hex")}`;
    const from = s.log.events.length;
    s.control(setClipboard(41n, false, text));
    await s.log.until(
      "ACK_CLIPBOARD 41",
      5000,
      (e): e is DeviceEvent => e.kind === "device" && e.message.type === "ack-clipboard" && e.message.sequence === 41n,
      from,
    );
    return "START_APP opened Settings; SET_CLIPBOARD acknowledged with its sequence";
  });

  await step("touch", args.skip, async () => {
    const s = need(stream, "stream");
    const shell = need(admin, "shell");
    const size = need(meta, "stream metadata");
    const display = need(probe, "probe result");
    const finger = (action: number, pointerId: bigint, fx: number, fy: number): void =>
      s.control(
        injectTouch({
          action,
          pointerId,
          x: Math.round(fx * size.width),
          y: Math.round(fy * size.height),
          screenWidth: size.width,
          screenHeight: size.height,
          pressure: action === MotionAction.UP ? 0 : 1,
          actionButton: 0,
          buttons: 0,
        }),
      );
    await shell.run("logcat -c");
    await listEntry(shell, display.height);
    const before = await currentFocus(shell);
    // Two fingers down, dragged apart, and up again: afterwards a single tap must still be a plain
    // tap. Both drag downwards as they spread: a drag is never a click, and at the top of a list it
    // scrolls nothing, whichever finger the list follows. Spreading sideways inside one row clicks
    // that row when the fingers lift, and the tap below then lands on whatever page that opened.
    finger(MotionAction.DOWN, 0n, 0.45, 0.4);
    finger(MotionAction.DOWN, 1n, 0.55, 0.4);
    for (let i = 1; i <= 4; i++) {
      finger(MotionAction.MOVE, 0n, 0.45 - i * 0.02, 0.4 + i * 0.02);
      finger(MotionAction.MOVE, 1n, 0.55 + i * 0.02, 0.4 + i * 0.02);
      await sleep(30);
    }
    finger(MotionAction.UP, 1n, 0.63, 0.48);
    finger(MotionAction.UP, 0n, 0.37, 0.48);
    await sleep(500);

    const target = await listEntry(shell, display.height);
    const settled = await currentFocus(shell);
    if (settled !== before) throw new Error(`the two-finger drag opened something; focused window is "${settled}"`);
    finger(MotionAction.DOWN, 0n, target.x / display.width, target.y / display.height);
    await sleep(80);
    finger(MotionAction.UP, 0n, target.x / display.width, target.y / display.height);
    const after = await waitForFocus(shell, "the tap did not open the list entry", (focus) => focus !== before);
    const warnings = (await shell.run("logcat -d -s scrcpy:W | grep -c -i -E 'pointer|unknown'"))
      .trim()
      .split(/\s+/)
      .pop();
    if (warnings !== "0") throw new Error(`scrcpy-server logged ${warnings} pointer warnings`);
    s.key(AndroidKey.BACK);
    await waitForFocus(shell, "BACK did not return to the Settings list", (focus) => focus === before);
    return `two-finger drag then tap at ${Math.round(target.x)},${Math.round(target.y)} opened ${after.split(" ").pop()}; BACK returned`;
  });

  await step("rotate", args.skip, async () => {
    const s = need(stream, "stream");
    const shell = need(admin, "shell");
    const size = need(meta, "stream metadata");
    const portrait = size.height >= size.width;
    const turn = async (wantPortrait: boolean): Promise<SessionChange> => {
      const from = s.log.events.length;
      s.control(rotateDevice());
      const event = await s.log.until(
        `a SESSION change to ${wantPortrait ? "portrait" : "landscape"}`,
        10_000,
        (e): e is SessionEvent => e.kind === "session" && e.session.height >= e.session.width === wantPortrait,
        from,
      );
      if (!isConfiglessCodec(size.videoCodec)) await s.config(10_000, from);
      await s.keyframe(10_000, from);
      return event.session;
    };
    // With auto-rotate on, scrcpy's ROTATE_DEVICE sets the rotation and immediately hands control
    // back to the sensor, so a device lying still never turns. Pin it for the duration.
    // last line only: the pty echoes the command line first
    const autoRotate = (await shell.run("settings get system accelerometer_rotation")).trim().endsWith("1");
    await shell.run("settings put system accelerometer_rotation 0");
    try {
      const turned = await turn(!portrait);
      const back = await turn(portrait);
      return `${size.width}x${size.height} → ${turned.width}x${turned.height} → ${back.width}x${back.height}, new config and keyframe each time`;
    } finally {
      await shell.run(
        `settings put system user_rotation 0; settings put system accelerometer_rotation ${autoRotate ? 1 : 0}`,
      );
    }
  });

  await step("keys", args.skip, async () => {
    const s = need(stream, "stream");
    const shell = need(admin, "shell");
    s.key(AndroidKey.HOME);
    const focus = await waitForFocus(
      shell,
      "HOME did not leave Settings",
      (f) => f !== "" && !f.includes(SETTINGS_PACKAGE),
    );
    await shell.run(`am force-stop ${SETTINGS_PACKAGE}`);
    return `HOME → ${focus.split(" ").pop()}`;
  });

  await step("teardown", args.skip, async () => {
    const s = need(stream, "stream");
    const shell = need(admin, "shell");
    s.ws.close();
    stream = undefined;
    for (let attempt = 0; attempt < 12; attempt++) {
      await sleep(500);
      if ((await serverProcesses(shell)).trim().endsWith("0"))
        return `no scrcpy process on the device after ${(attempt + 1) * 0.5} s`;
    }
    throw new Error(
      `scrcpy-server still running on the device: ${(await shell.run("ps -A -o PID,ARGS | grep 'genymobile[.]scrcpy'")).trim()}`,
    );
  });

  await step("concurrent", args.skip, async () => {
    const serial = need(device, "device").serial;
    const sessions = await Promise.all([1, 2].map(() => openStream(client, { serial, audio: "false" })));
    try {
      await Promise.all(sessions.map((session) => session.keyframe(30_000, 0)));
    } finally {
      for (const session of sessions) session.ws.close();
    }
    return "two simultaneous viewers both reached a keyframe";
  });

  await step("abort", args.skip, async () => {
    const serial = need(device, "device").serial;
    const shell = need(admin, "shell");
    for (const delay of [0, 60, 250, 900]) {
      const ws = await client.socket("/ws/stream", { serial, audio: "false" });
      await sleep(delay);
      ws.close();
    }
    const session = await openStream(client, { serial, audio: "false" });
    await session.keyframe(30_000, 0);
    session.ws.close();
    for (let attempt = 0; attempt < 16; attempt++) {
      await sleep(500);
      if ((await serverProcesses(shell)).trim().endsWith("0"))
        return "4 sessions closed mid-setup left nothing behind; the next one streamed";
    }
    throw new Error(
      `leaked scrcpy-server processes: ${(await shell.run("ps -A -o PID,ARGS | grep 'genymobile[.]scrcpy'")).trim()}`,
    );
  });

  await step("audio", args.skip, async () => {
    const session = await openStream(client, {
      serial: need(device, "device").serial,
      audio: "true",
      audioCodec: "opus",
    });
    try {
      const audioCodec = (await session.metadata(30_000)).meta.audioCodec;
      if (audioCodec === "disabled") return "device reported audio capture disabled (video continues)";
      if (audioCodec !== "opus") throw new Error(`asked for opus, session reports ${audioCodec}`);
      await session.log.until("an audio packet", 10_000, (e): e is AudioEvent => e.kind === "audio", 0);
      await sleep(1000);
      const packets = session.log.events.filter((e: AnyStreamEvent) => e.kind === "audio").length;
      return `opus, ${packets} packets in the first second or so`;
    } finally {
      session.ws.close();
    }
  });

  await step("codecs", args.skip, async () => {
    const serial = need(device, "device").serial;
    const lines: string[] = [];
    for (const codec of codecs()) {
      const session = await openStream(client, { serial, videoCodec: codec, audio: "false", maxSize: "1280" });
      try {
        const sessionMeta = (await session.metadata(30_000)).meta;
        if (sessionMeta.videoCodec !== codec) throw new Error(`asked for ${codec}, got ${sessionMeta.videoCodec}`);
        const config = isConfiglessCodec(codec) ? undefined : (await session.config(15_000, 0)).packet;
        lines.push(checkDecodable(codec, sessionMeta, config, (await session.keyframe(15_000, 0)).packet));
      } finally {
        session.ws.close();
      }
      await sleep(700);
    }
    return lines.join(" | ");
  });

  await step("shell", args.skip, async () => {
    const shell = new Shell(await client.socket("/ws/shell", { serial: need(device, "device").serial }));
    const output = await shell.run("echo wsc-$((6*7))");
    if (!output.includes("wsc-42")) throw new Error(`unexpected output: ${JSON.stringify(output.slice(-120))}`);
    shell.ws.send(JSON.stringify({ type: "resize", cols: 132, rows: 43 }));
    const size = await shell.run("stty size");
    if (!size.includes("43 132")) throw new Error(`resize not applied: ${JSON.stringify(size.slice(-60))}`);
    shell.ws.send(encoder.encode("exit 3\n"));
    const exit = await shell.log.until("shell exit", 10_000, (e): e is ShellExit => e.kind === "exit", 0);
    if (exit.code !== 3) throw new Error(`exit code ${exit.code}, expected 3`);
    return "pty echo, resize to 132x43 and exit code 3 all observed";
  });

  await step("files", args.skip, async () => {
    const serial = need(device, "device").serial;
    const files = new Files(await client.socket("/ws/files", { serial }));
    try {
      const entries = await files.list("/sdcard");
      if (!entries.some((entry) => entry.name === "Download" && entry.isDir))
        throw new Error("/sdcard has no Download directory");
      const data = new Uint8Array(randomBytes(SMOKE_FILE_BYTES));
      const acked = await files.push(SMOKE_FILE, data);
      const stat = await files.stat(SMOKE_FILE);
      if (stat.size !== data.length) throw new Error(`pushed ${data.length} B, device has ${stat.size} B`);
      const pulled = await files.pull(SMOKE_FILE);
      if (Buffer.compare(pulled, data) !== 0) throw new Error(`pulled ${pulled.length} B differ from what was pushed`);
      const deleted = await client.request<DeleteFilesResponse>("POST", "/api/devices/files/delete", {
        serial,
        paths: [SMOKE_FILE],
      });
      if (!deleted.ok) throw new Error(`delete failed: ${JSON.stringify(deleted.errors)}`);
      const missing = await files.pull(SMOKE_FILE).then(
        () => false,
        () => true,
      );
      if (!missing) throw new Error("the file could still be pulled after delete");
      await files.list("/sdcard/Download");
      return `${entries.length} entries in /sdcard; ${data.length} B pushed (${acked} B acked), pulled identical, deleted; channel usable after a failed pull`;
    } finally {
      files.ws.close();
    }
  });

  await step("power", args.skip, async () => {
    const serial = need(device, "device").serial;
    // Sleeping a device that has a PIN, pattern or password locks it, and nothing here can unlock
    // it again: the rest of a test session would be stuck on the lock screen.
    const credential = /CredentialType:\s*(\w+)/.exec(
      await need(admin, "shell").run("dumpsys lock_settings | grep -m1 CredentialType"),
    )?.[1];
    if (credential !== undefined && credential !== "NONE")
      throw new SkipStep(`sleeping would lock the device (screen lock: ${credential}); set the lock to None to run it`);
    const state = await client.request<ScreenStateResponse>(
      "GET",
      `/api/devices/screen-state?serial=${encodeURIComponent(serial)}`,
    );
    const asleep = await client.request<{ awake: boolean }>("POST", "/api/devices/sleep-wake", {
      serial,
      action: "sleep",
    });
    const awake = await client.request<{ awake: boolean }>("POST", "/api/devices/sleep-wake", {
      serial,
      action: "wake",
    });
    if (asleep.awake || !awake.awake) throw new Error(`sleep → awake=${asleep.awake}, wake → awake=${awake.awake}`);
    return `was awake=${state.awake} locked=${state.locked}; sleep and wake both took effect`;
  });

  await step("callstate", args.skip, async () => {
    const serial = need(device, "device").serial;
    // what the hang-up button asks before it sends its key: the route's answer against the device's own
    const state = await client.request<CallStateResponse>(
      "GET",
      `/api/devices/call-state?serial=${encodeURIComponent(serial)}`,
    );
    const shell = need(admin, "shell");
    const slots = [...(await shell.run("dumpsys telephony.registry | grep mCallState=")).matchAll(/mCallState=(\d+)/g)];
    if (slots.length === 0) throw new Error("the device reports no call state at all");
    // the section the route reads Telecom's calls from: without it the hang-up button could never send its key
    if (!(await shell.run("dumpsys telecom | grep -m1 mCalls")).includes("mCalls"))
      throw new Error("dumpsys telecom has no mCalls section on this device");
    const idle = slots.every((slot) => slot[1] === "0");
    if (idle && state.inCall) throw new Error("the route says a call is up, the device says every SIM slot is idle");
    // During a call the route must say so, or the button is dead on this device: the line's format is the device's own.
    if (!idle && !state.inCall) {
      const calls = await shell.run("dumpsys telecom | grep -F '[Call id=' | cut -c1-80");
      throw new Error(`a SIM slot is in a call and the route says none; Telecom lists: ${calls.trim() || "nothing"}`);
    }
    return `SIM slots ${slots.map((slot) => slot[1]).join("/")}, inCall=${String(state.inCall)}`;
  });

  await step("callaudio", args.skip, async () => {
    const config = await client.request<ConfigResponse>("GET", "/api/config");
    if (!config.callAudio.enabled) throw new SkipStep("the server runs without CALL_AUDIO=1");
    type CallEvent = { kind: "status"; status: CallAudioStatus } | { kind: "ear"; bytes: number };
    type StatusEvent = Extract<CallEvent, { kind: "status" }>;
    const log = new EventLog<CallEvent>();
    const ws = await client.socket("/ws/call-audio", {});
    ws.addEventListener("close", (e) => log.emit({ kind: "close", code: e.code, reason: e.reason }));
    ws.addEventListener("message", (e) => {
      if (typeof e.data === "string") log.emit({ kind: "status", status: JSON.parse(e.data) as CallAudioStatus });
      else if (e.data instanceof ArrayBuffer) log.emit({ kind: "ear", bytes: e.data.byteLength });
    });
    try {
      const { status } = await log.until(
        "the call audio status",
        3000,
        (e): e is StatusEvent => e.kind === "status",
        0,
      );
      if (!status.available) throw new Error(`enabled but not available: ${status.message}`);
      if (!status.call) return "available; no call is up";
      // a call is up: its far end must reach a socket that joins
      ws.send(JSON.stringify({ type: "join" }));
      await log.until("far-end audio", 3000, (e): e is Extract<CallEvent, { kind: "ear" }> => e.kind === "ear");
      const mine = status.link === need(device, "device").bluetoothAddress;
      return `the far end of ${mine ? "this device's" : "another phone's"} call is arriving`;
    } finally {
      ws.close();
    }
  });

  admin?.ws.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} steps passed`);
  process.exit(failed.length === 0 ? 0 : 1);
}

await main();
