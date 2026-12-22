/**
 * Call audio end to end, without a phone and without Bluetooth: `bun run loopback`.
 *
 * Starts a PipeWire and a WirePlumber of its own (in a temporary directory; the desktop's audio
 * and session bus are never touched), a `pw-loopback` whose two nodes are named like a phone's
 * hands-free nodes and feed what "our microphone" plays straight back as "the far end", and the
 * built server with CALL_AUDIO=1. Two sockets then play the two browsers of a call: one sends
 * short tones as the microphone, the other counts them at the far end and times how long they
 * took. Checked: the status, both wire forms (S16 and G.722), silence when nobody talks, the
 * microphone changing hands, and the phone's nodes going away and coming back.
 *
 *   bun run loopback [--binary ./dist/webscrcpy] [--soak SECONDS]
 *
 * `--soak` goes on talking for that long after the checks, half a minute to a line: for watching
 * the delay and the gaps settle, or what they do while the machine is busy with something else.
 *
 * Needs `bun run build` first, and pipewire ≥ 1.4, wireplumber and pw-loopback on PATH.
 * Exit code 1 when any check fails; the server's log is printed then.
 */
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { G722Decoder, G722Encoder } from "@common/g722.ts";
import {
  CALL_AUDIO_FRAME_SAMPLES,
  CALL_AUDIO_RATE,
  type CallAudioCodec,
  CallAudioFrame,
  type CallAudioStatus,
} from "@common/protocol.ts";

const PHONE = "AA:BB:CC:DD:EE:FF";
const PHONE_NODES = [
  "-i",
  "media.class=Audio/Sink node.name=bluez_output.AA_BB_CC_DD_EE_FF.1",
  "-o",
  "media.class=Audio/Source node.name=bluez_input.AA_BB_CC_DD_EE_FF.0",
];
const NO_HARDWARE = `wireplumber.profiles = {
  main = {
    hardware.audio = disabled
    hardware.bluetooth = disabled
    hardware.video-capture = disabled
  }
}
`;

const SAMPLES_PER_MS = CALL_AUDIO_RATE / 1000;
/** A tone of TONE_MS every TONE_EVERY_MS: long enough to measure, short enough that a gap inside one shows. */
const TONE_MS = 100;
const TONE_EVERY_MS = 400;
const TONE_AMPLITUDE = 8000;
/** The analysis looks at the signal in blocks of this length; both test frequencies fit it in whole cycles. */
const BLOCK_MS = 10;
const BLOCK_SAMPLES = BLOCK_MS * SAMPLES_PER_MS;
const FIRST_VOICE_HZ = 1000;
const SECOND_VOICE_HZ = 2500;
/** A block counts as tone above this amplitude, as silence below a tenth of it. */
const HEARD_AMPLITUDE = TONE_AMPLITUDE / 4;
/** What a tone may arrive longer or shorter by: the edges smear over the resamplers and a block is 10 ms. */
const TONE_TOLERANCE_MS = 25;
/** The share of tones that must arrive whole. On a machine without real-time scheduling PipeWire itself loses a cycle now and then. */
const WHOLE_SHARE = 0.8;
const MAX_DELAY_MS = 250;

type HeaderWebSocket = new (url: string, options: { headers: Record<string, string> }) => WebSocket;
const BunWebSocket = WebSocket as unknown as HeaderWebSocket;

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

async function until(what: string, ms: number, done: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = performance.now() + ms;
  while (!(await done())) {
    if (performance.now() > deadline) throw new Error(`timed out after ${String(ms)} ms waiting for ${what}`);
    await sleep(50);
  }
}

// ---------------------------------------------------------------- the signal

/** `ms` of a tone with soft edges, or of silence when `frequency` is 0. */
function tone(frequency: number, ms: number): Int16Array {
  const out = new Int16Array(ms * SAMPLES_PER_MS);
  const edge = 5 * SAMPLES_PER_MS;
  for (let i = 0; frequency > 0 && i < out.length; i++) {
    const ramp = Math.min(1, i / edge, (out.length - i) / edge);
    out[i] = Math.round(TONE_AMPLITUDE * ramp * Math.sin((2 * Math.PI * frequency * i) / CALL_AUDIO_RATE));
  }
  return out;
}

/** Amplitude of `frequency` in one block (Goertzel). */
function amplitudeAt(samples: Int16Array, start: number, frequency: number): number {
  const coefficient = 2 * Math.cos((2 * Math.PI * frequency) / CALL_AUDIO_RATE);
  let previous = 0;
  let beforeThat = 0;
  for (let i = 0; i < BLOCK_SAMPLES; i++) {
    const value = (samples[start + i] ?? 0) + coefficient * previous - beforeThat;
    beforeThat = previous;
    previous = value;
  }
  const power = previous * previous + beforeThat * beforeThat - coefficient * previous * beforeThat;
  return (2 * Math.sqrt(Math.max(0, power))) / BLOCK_SAMPLES;
}

interface HeardFrame {
  /** performance.now() when it arrived */
  at: number;
  kind: number;
  pcm: Int16Array;
}

interface HeardTone {
  /** when its first sample left the server, as near as the arrival of its frame tells */
  at: number;
  ms: number;
}

interface Heard {
  tones: HeardTone[];
  /** the loudest block that was neither tone nor the block next to one, where a tone's edge falls */
  floor: number;
}

/** The tones of `frequency` in what arrived at or after `since`. */
function tonesIn(frames: readonly HeardFrame[], since: number, frequency: number): Heard {
  const heard = frames.filter((frame) => frame.at >= since);
  const samples = new Int16Array(heard.reduce((sum, frame) => sum + frame.pcm.length, 0));
  /** for each sample, when it left the server: its frame's arrival, less the samples that came after it */
  const times = new Float64Array(samples.length);
  let at = 0;
  for (const frame of heard) {
    samples.set(frame.pcm, at);
    for (let i = 0; i < frame.pcm.length; i++) times[at + i] = frame.at - (frame.pcm.length - i) / SAMPLES_PER_MS;
    at += frame.pcm.length;
  }
  const levels: number[] = [];
  for (let start = 0; start + BLOCK_SAMPLES <= samples.length; start += BLOCK_SAMPLES)
    levels.push(amplitudeAt(samples, start, frequency));
  const isTone = (block: number): boolean => (levels[block] ?? 0) >= HEARD_AMPLITUDE;
  const tones: HeardTone[] = [];
  let floor = 0;
  let open: HeardTone | undefined;
  levels.forEach((level, block) => {
    if (isTone(block)) {
      open ??= { at: times[block * BLOCK_SAMPLES] ?? 0, ms: 0 };
      open.ms += BLOCK_MS;
      return;
    }
    if (open) tones.push(open);
    open = undefined;
    if (!isTone(block - 1) && !isTone(block + 1)) floor = Math.max(floor, level);
  });
  if (open) tones.push(open);
  return { tones, floor };
}

// ---------------------------------------------------------------- one browser

class Browser {
  readonly statuses: CallAudioStatus[] = [];
  readonly frames: HeardFrame[] = [];
  private decoder = new G722Decoder();
  private encoder = new G722Encoder();

  private constructor(private readonly ws: WebSocket) {
    ws.binaryType = "arraybuffer";
    ws.addEventListener("message", (event: MessageEvent<string | ArrayBuffer>) => {
      if (typeof event.data === "string") {
        this.statuses.push(JSON.parse(event.data) as CallAudioStatus);
        return;
      }
      const bytes = new Uint8Array(event.data);
      const kind = bytes[0] ?? -1;
      const audio = bytes.slice(1);
      const pcm = kind === CallAudioFrame.G722 ? this.decoder.decode(audio) : new Int16Array(audio.buffer);
      this.frames.push({ at: performance.now(), kind, pcm });
    });
  }

  static open(origin: string, cookie: string): Promise<Browser> {
    const { promise, resolve, reject } = Promise.withResolvers<Browser>();
    const ws = new BunWebSocket(`${origin.replace("http", "ws")}/ws/call-audio`, { headers: { Cookie: cookie } });
    const browser = new Browser(ws);
    ws.addEventListener("open", () => resolve(browser), { once: true });
    ws.addEventListener("close", (e) => reject(new Error(`/ws/call-audio refused (${String(e.code)})`)), {
      once: true,
    });
    return promise;
  }

  get status(): CallAudioStatus | undefined {
    return this.statuses[this.statuses.length - 1];
  }

  /** A new coder in each direction, as the protocol says a join brings. */
  join(codec: CallAudioCodec): void {
    this.decoder = new G722Decoder();
    this.encoder = new G722Encoder();
    this.ws.send(JSON.stringify({ type: "join", codec }));
  }

  say(message: "leave" | "take"): void {
    this.ws.send(JSON.stringify({ type: message }));
  }

  /**
   * Sends `count` tones as the microphone, a frame every 20 ms by the clock like a real one.
   * Returns when each tone began: the moment its first sample would have been spoken.
   */
  async talk(codec: CallAudioCodec, frequency: number, count: number): Promise<number[]> {
    const signal = new Int16Array(count * TONE_EVERY_MS * SAMPLES_PER_MS);
    for (let n = 0; n < count; n++) signal.set(tone(frequency, TONE_MS), n * TONE_EVERY_MS * SAMPLES_PER_MS);
    const start = performance.now();
    for (let sent = 0; sent < signal.length; sent += CALL_AUDIO_FRAME_SAMPLES) {
      // a frame goes out when its last sample has been "captured"
      const due = start + (sent + CALL_AUDIO_FRAME_SAMPLES) / SAMPLES_PER_MS;
      while (performance.now() < due) await sleep(1);
      const frame = signal.subarray(sent, sent + CALL_AUDIO_FRAME_SAMPLES);
      const audio = codec === "g722" ? this.encoder.encode(frame) : new Uint8Array(frame.slice().buffer);
      const out = new Uint8Array(1 + audio.length);
      out[0] = codec === "g722" ? CallAudioFrame.G722 : CallAudioFrame.PCM;
      out.set(audio, 1);
      this.ws.send(out);
    }
    return Array.from({ length: count }, (_, n) => start + n * TONE_EVERY_MS);
  }

  close(): void {
    this.ws.close();
  }
}

// ---------------------------------------------------------------- the checks

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

const checks: Check[] = [];

function check(name: string, ok: boolean, detail: string): void {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${detail}`);
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[sorted.length >> 1] ?? Number.NaN;
}

/** `talker` sends tones, `listener` must hear them all, mostly whole, and soon. */
async function roundTrip(
  name: string,
  talker: Browser,
  listener: Browser,
  codec: CallAudioCodec,
  count = 12,
): Promise<void> {
  const since = performance.now();
  const sent = await talker.talk(codec, FIRST_VOICE_HZ, count);
  await sleep(500);
  const wire = codec === "g722" ? CallAudioFrame.G722 : CallAudioFrame.PCM;
  const frames = listener.frames.filter((frame) => frame.at >= since);
  const { tones, floor } = tonesIn(listener.frames, since, FIRST_VOICE_HZ);
  const whole = tones.filter((heard) => Math.abs(heard.ms - TONE_MS) <= TONE_TOLERANCE_MS).length;
  const delays = tones.map((heard, n) => heard.at - (sent[n] ?? 0));
  const delay = median(delays);
  const bytes = frames.reduce(
    (sum, frame) => sum + 1 + (frame.kind === CallAudioFrame.G722 ? frame.pcm.length / 2 : frame.pcm.length * 2),
    0,
  );
  const seconds = ((frames[frames.length - 1]?.at ?? since) - (frames[0]?.at ?? since)) / 1000;
  check(
    name,
    frames.every((frame) => frame.kind === wire) &&
      tones.length === count &&
      whole >= count * WHOLE_SHARE &&
      delay < MAX_DELAY_MS &&
      floor < HEARD_AMPLITUDE / 10,
    `${String(tones.length)}/${String(count)} tones heard, ${String(whole)} whole; delay ${delay.toFixed(0)} ms ` +
      `(${Math.min(...delays).toFixed(0)}–${Math.max(...delays).toFixed(0)}); between tones ${floor.toFixed(0)} of ${String(TONE_AMPLITUDE)}; ` +
      `${((bytes * 8) / seconds / 1000).toFixed(0)} kbit/s to the listener`,
  );
}

async function run(origin: string, phone: { restart(): Promise<void> }, soakSeconds: number): Promise<void> {
  const page = await fetch(`${origin}/`);
  const cookie = page.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
  const alice = await Browser.open(origin, cookie);
  const bob = await Browser.open(origin, cookie);
  try {
    await until("a call on the fake phone", 15_000, () => alice.status?.call === true);
    const status = alice.status;
    check("the phone's nodes are a call", status?.available === true && status.link === PHONE, JSON.stringify(status));

    alice.join("pcm");
    bob.join("pcm");
    // the link takes a moment to carry audio once the streams are on it
    await sleep(1000);
    await roundTrip("S16 from one browser to the far end and back to another", alice, bob, "pcm");
    check(
      "the first to talk holds the microphone",
      alice.status?.microphone === "yours" && bob.status?.microphone === "taken",
      `${String(alice.status?.microphone)} / ${String(bob.status?.microphone)}`,
    );

    const quietSince = performance.now();
    await sleep(1000);
    const quiet = tonesIn(bob.frames, quietSince, FIRST_VOICE_HZ);
    check(
      "nobody talking is silence, and still audio",
      quiet.tones.length === 0 && bob.frames.some((frame) => frame.at >= quietSince),
      `loudest block ${quiet.floor.toFixed(0)}`,
    );

    alice.join("g722");
    bob.join("g722");
    await sleep(300);
    await roundTrip("G.722 both ways", alice, bob, "g722");

    // the microphone changes hands: what Alice says from now on must not reach the call
    bob.say("take");
    await until("the microphone to change hands", 3000, () => bob.status?.microphone === "yours");
    check(
      "another browser can take the microphone",
      alice.status?.microphone === "taken",
      `the one who had it sees "${String(alice.status?.microphone)}"`,
    );
    const takenSince = performance.now();
    const [, bobSent] = await Promise.all([
      alice.talk("g722", SECOND_VOICE_HZ, 5),
      bob.talk("g722", FIRST_VOICE_HZ, 5),
    ]);
    await sleep(500);
    const fromBob = tonesIn(alice.frames, takenSince, FIRST_VOICE_HZ).tones.length;
    const fromAlice = tonesIn(alice.frames, takenSince, SECOND_VOICE_HZ).tones.length;
    check(
      "only the one who took it is heard",
      fromBob === bobSent.length && fromAlice === 0,
      `${String(fromBob)}/5 of the new talker's tones, ${String(fromAlice)} of the old one's`,
    );

    bob.say("leave");
    await until("the microphone to be free", 3000, () => alice.status?.microphone === "free");
    await sleep(300);
    const leftSince = performance.now();
    await sleep(500);
    check(
      "leaving frees the microphone and stops the far end",
      !bob.frames.some((frame) => frame.at >= leftSince),
      `${String(bob.frames.filter((frame) => frame.at >= leftSince).length)} frames after leaving`,
    );

    const before = alice.statuses.length;
    await phone.restart();
    await until("the call to end with the phone's nodes", 5000, () =>
      alice.statuses.slice(before).some((s) => !s.call),
    );
    await until("the call to come back", 15_000, () => alice.status?.call === true);
    bob.join("g722");
    await sleep(1000);
    await roundTrip("audio again after the phone's nodes were replaced", alice, bob, "g722");

    const perLine = 30_000 / TONE_EVERY_MS;
    for (let done = 0; done < soakSeconds; done += 30)
      await roundTrip(`soak, ${String(done)}–${String(done + 30)} s`, alice, bob, "g722", perLine);
  } finally {
    alice.close();
    bob.close();
  }
}

// ---------------------------------------------------------------- the stage

interface Stage {
  origin: string;
  phone: { restart(): Promise<void> };
  serverLog(): Promise<string>;
  close(): Promise<void>;
}

async function freePort(): Promise<number> {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop(true);
  return port;
}

async function stage(binary: string): Promise<Stage> {
  const root = mkdtempSync(join(tmpdir(), "webscrcpy-loopback-"));
  const runtime = join(root, "run");
  mkdirSync(runtime, { mode: 0o700 });
  mkdirSync(join(root, "config/wireplumber/wireplumber.conf.d"), { recursive: true });
  await Bun.write(join(root, "config/wireplumber/wireplumber.conf.d/10-no-hardware.conf"), NO_HARDWARE);
  // Everything a client would use to find the desktop's own audio or session bus is taken away.
  const { DBUS_SESSION_BUS_ADDRESS: _bus, PIPEWIRE_REMOTE: _remote, PULSE_SERVER: _pulse, ...inherited } = process.env;
  const env = {
    ...inherited,
    XDG_RUNTIME_DIR: runtime,
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_STATE_HOME: join(root, "state"),
  };
  const children: Bun.Subprocess[] = [];
  const spawn = (command: string[], log: string, extra: Record<string, string> = {}): Bun.Subprocess => {
    const output = openSync(join(root, log), "a");
    const child = Bun.spawn(command, { env: { ...env, ...extra }, stdout: output, stderr: output });
    closeSync(output);
    children.push(child);
    return child;
  };
  const stop = async (child: Bun.Subprocess): Promise<void> => {
    child.kill();
    await child.exited;
  };
  const close = async (): Promise<void> => {
    for (const child of children.reverse()) await stop(child);
    rmSync(root, { recursive: true, force: true });
  };
  try {
    spawn(["pipewire"], "pipewire.log");
    await until("PipeWire's socket", 10_000, () => existsSync(join(runtime, "pipewire-0")));
    spawn(["wireplumber"], "wireplumber.log");
    const startPhone = (): Bun.Subprocess =>
      spawn(["pw-loopback", "-c", "1", "-m", "[ MONO ]", ...PHONE_NODES], "phone.log");
    let phone = startPhone();
    const port = await freePort();
    const origin = `http://127.0.0.1:${String(port)}`;
    spawn([binary], "server.log", { PORT: String(port), DATA_ROOT: join(root, "data"), CALL_AUDIO: "1" });
    await until("the server", 15_000, () =>
      fetch(`${origin}/api/config`).then(
        (response) => response.ok,
        () => false,
      ),
    );
    return {
      origin,
      phone: {
        restart: async () => {
          await stop(phone);
          phone = startPhone();
        },
      },
      serverLog: () => Bun.file(join(root, "server.log")).text(),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

function flag(name: string, fallback: string): string {
  const at = Bun.argv.indexOf(name);
  return at > 0 ? (Bun.argv[at + 1] ?? fallback) : fallback;
}

const theStage = await stage(flag("--binary", "./dist/webscrcpy"));
// interrupted: the daemons must not be left running
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => void theStage.close().then(() => process.exit(130)));
let failure: unknown;
try {
  await run(theStage.origin, theStage.phone, Number(flag("--soak", "0")));
} catch (error) {
  failure = error;
}
const failed = checks.filter((entry) => !entry.ok);
if (failure !== undefined) console.log(`FAIL ${failure instanceof Error ? failure.message : String(failure)}`);
if (failure !== undefined || failed.length > 0) console.log(`--- server log\n${await theStage.serverLog()}`);
await theStage.close();
console.log(`\n${String(checks.length - failed.length)}/${String(checks.length)} checks passed`);
process.exit(failure === undefined && failed.length === 0 ? 0 : 1);
