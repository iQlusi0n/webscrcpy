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
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  /** the loudest block, at any pitch, that was neither a tone nor the block next to one, where a tone's edge falls */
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
  /** per block: how loud `frequency` is, and how loud the block is altogether, both as the amplitude of a sine */
  const pitched: number[] = [];
  const overall: number[] = [];
  for (let start = 0; start + BLOCK_SAMPLES <= samples.length; start += BLOCK_SAMPLES) {
    pitched.push(amplitudeAt(samples, start, frequency));
    let energy = 0;
    for (let i = 0; i < BLOCK_SAMPLES; i++) energy += (samples[start + i] ?? 0) ** 2;
    overall.push(Math.sqrt((2 * energy) / BLOCK_SAMPLES));
  }
  const isTone = (block: number): boolean => (pitched[block] ?? 0) >= HEARD_AMPLITUDE;
  const tones: HeardTone[] = [];
  let floor = 0;
  let open: HeardTone | undefined;
  overall.forEach((level, block) => {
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
  // Each tone is looked for where it was sent: a gap inside one makes two pieces of it, not an extra tone.
  const arrivals = sent.map((at) => tones.filter((tone) => tone.at >= at && tone.at < at + TONE_EVERY_MS));
  const heard = arrivals.filter((pieces) => pieces.length > 0);
  const whole = heard.filter(
    (pieces) => pieces.length === 1 && Math.abs((pieces[0]?.ms ?? 0) - TONE_MS) <= TONE_TOLERANCE_MS,
  ).length;
  const delays = arrivals.flatMap((pieces, n) => (pieces[0] ? [pieces[0].at - (sent[n] ?? 0)] : []));
  const delay = median(delays);
  const bytes = frames.reduce(
    (sum, frame) => sum + 1 + (frame.kind === CallAudioFrame.G722 ? frame.pcm.length / 2 : frame.pcm.length * 2),
    0,
  );
  const seconds = ((frames[frames.length - 1]?.at ?? since) - (frames[0]?.at ?? since)) / 1000;
  check(
    name,
    frames.every((frame) => frame.kind === wire) &&
      heard.length === count &&
      whole >= count * WHOLE_SHARE &&
      delay < MAX_DELAY_MS &&
      floor < HEARD_AMPLITUDE / 10,
    `${String(heard.length)}/${String(count)} tones heard, ${String(whole)} whole; delay ${delay.toFixed(0)} ms ` +
      `(${Math.min(...delays).toFixed(0)}–${Math.max(...delays).toFixed(0)}); between tones ${floor.toFixed(0)} of ${String(TONE_AMPLITUDE)}; ` +
      `${((bytes * 8) / seconds / 1000).toFixed(0)} kbit/s to the listener`,
  );
}

async function run(stage: Stage, soakSeconds: number): Promise<void> {
  const origin = stage.origin;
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
      quiet.floor < HEARD_AMPLITUDE / 10 && bob.frames.some((frame) => frame.at >= quietSince),
      `loudest block ${quiet.floor.toFixed(0)} of ${String(TONE_AMPLITUDE)}`,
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
    await stage.restartPhone();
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

async function freePort(): Promise<number> {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop(true);
  return port;
}

const LOGS = ["pipewire.log", "wireplumber.log", "phone.log", "server.log"] as const;
type LogName = (typeof LOGS)[number];

/** The daemons, the stand-in phone and the server, in a directory of their own. Made before anything starts, so that an interruption at any point can take it all down. */
class Stage {
  origin = "";
  private readonly root = mkdtempSync(join(tmpdir(), "webscrcpy-loopback-"));
  private readonly env: Record<string, string | undefined>;
  private readonly children: Bun.Subprocess[] = [];
  private phone: Bun.Subprocess | undefined;

  constructor() {
    const runtime = join(this.root, "run");
    mkdirSync(runtime, { mode: 0o700 });
    const config = join(this.root, "config/wireplumber/wireplumber.conf.d");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "10-no-hardware.conf"), NO_HARDWARE);
    // Everything a client would use to find the desktop's own audio or session bus is taken away.
    const {
      DBUS_SESSION_BUS_ADDRESS: _bus,
      PIPEWIRE_REMOTE: _remote,
      PULSE_SERVER: _pulse,
      ...inherited
    } = process.env;
    this.env = {
      ...inherited,
      XDG_RUNTIME_DIR: runtime,
      XDG_CONFIG_HOME: join(this.root, "config"),
      XDG_STATE_HOME: join(this.root, "state"),
    };
  }

  async start(binary: string): Promise<void> {
    this.spawn(["pipewire"], "pipewire.log");
    await until("PipeWire's socket", 10_000, () => existsSync(join(this.root, "run/pipewire-0")));
    this.spawn(["wireplumber"], "wireplumber.log");
    this.startPhone();
    const port = await freePort();
    this.origin = `http://127.0.0.1:${String(port)}`;
    this.spawn([binary], "server.log", { PORT: String(port), DATA_ROOT: join(this.root, "data"), CALL_AUDIO: "1" });
    await until("the server", 15_000, () =>
      fetch(`${this.origin}/api/config`).then(
        (response) => response.ok,
        () => false,
      ),
    );
  }

  /** The phone's nodes go away and new ones come under the same names. */
  async restartPhone(): Promise<void> {
    this.phone?.kill();
    await this.phone?.exited;
    this.startPhone();
  }

  /** What the processes wrote, for whoever has to find out why a run failed. */
  logs(names: readonly LogName[]): string {
    return names
      .map((name) => {
        const path = join(this.root, name);
        return `--- ${name}\n${existsSync(path) ? readFileSync(path, "utf8") : "(not started)"}`;
      })
      .join("\n");
  }

  async close(): Promise<void> {
    for (const child of this.children.reverse()) {
      child.kill();
      await child.exited;
    }
    rmSync(this.root, { recursive: true, force: true });
  }

  private startPhone(): void {
    this.phone = this.spawn(["pw-loopback", "-c", "1", "-m", "[ MONO ]", ...PHONE_NODES], "phone.log");
  }

  private spawn(command: string[], log: LogName, extra: Record<string, string> = {}): Bun.Subprocess {
    const output = openSync(join(this.root, log), "a");
    const child = Bun.spawn(command, { env: { ...this.env, ...extra }, stdout: output, stderr: output });
    closeSync(output);
    this.children.push(child);
    return child;
  }
}

function flag(name: string, fallback: string): string {
  const at = Bun.argv.indexOf(name);
  return at > 0 ? (Bun.argv[at + 1] ?? fallback) : fallback;
}

const theStage = new Stage();
// interrupted, at any point from here on: the daemons must not be left running
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => void theStage.close().then(() => process.exit(130)));
let started = false;
let failure: unknown;
try {
  await theStage.start(flag("--binary", "./dist/webscrcpy"));
  started = true;
  await run(theStage, Number(flag("--soak", "0")));
} catch (error) {
  failure = error;
}
const failed = checks.filter((entry) => !entry.ok);
if (failure !== undefined) console.log(`FAIL ${failure instanceof Error ? failure.message : String(failure)}`);
// a stage that did not come up: every process's log; a check that failed: the server's
if (failure !== undefined || failed.length > 0) console.log(theStage.logs(started ? ["server.log"] : LOGS));
await theStage.close();
console.log(`\n${String(checks.length - failed.length)}/${String(checks.length)} checks passed`);
process.exit(failure === undefined && failed.length === 0 ? 0 : 1);
