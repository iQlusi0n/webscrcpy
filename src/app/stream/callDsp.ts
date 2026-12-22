/**
 * Signal pieces for call audio, shared by the worklet (callAudioWorklet.ts) and its tests: the
 * call runs at CALL_AUDIO_RATE and the browser's audio context at whatever the sound card uses,
 * and the context cannot simply be opened at the call's rate (Firefox refuses to connect a
 * microphone to a context of another rate). Pure: no Web Audio in here.
 */
import { Playout, type PlayoutLimits } from "@common/playout.ts";

/** Zero crossings of the sinc kept on each side: stopband around -70 dB with the window below. */
const ZERO_CROSSINGS = 12;
const TABLE_STEPS = 256;
/** Cutoff as a share of the lower of the two Nyquist frequencies; the rest is the transition band. */
const CUTOFF = 0.92;

function buildKernel(): Float32Array {
  const table = new Float32Array(ZERO_CROSSINGS * TABLE_STEPS + 2);
  for (let i = 0; i < table.length; i++) {
    const t = i / TABLE_STEPS;
    if (t >= ZERO_CROSSINGS) break;
    const sinc = t === 0 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t);
    const x = t / ZERO_CROSSINGS;
    // Blackman window, one-sided
    table[i] = sinc * (0.42 + 0.5 * Math.cos(Math.PI * x) + 0.08 * Math.cos(2 * Math.PI * x));
  }
  return table;
}

const KERNEL = buildKernel();

/**
 * Streaming sample-rate converter (windowed-sinc interpolation), for any pair of rates. Feed it
 * blocks of any size; it keeps the history it needs and returns what it can produce so far.
 */
export class Resampler {
  /** input samples per output sample */
  private readonly step: number;
  /** kernel stretch: below 1 when the kernel must also remove what the lower rate cannot carry */
  private readonly scale: number;
  /** input samples the kernel reaches on each side of an output sample */
  private readonly half: number;
  private buffer: Float32Array;
  private length: number;
  /** where in `buffer` the next output sample sits */
  private position: number;

  constructor(inputRate: number, outputRate: number) {
    this.step = inputRate / outputRate;
    this.scale = Math.min(1, outputRate / inputRate) * CUTOFF;
    this.half = Math.ceil(ZERO_CROSSINGS / this.scale);
    this.buffer = new Float32Array(4096);
    // silence before the first sample, so the first outputs have a past to look at
    this.length = this.half;
    this.position = this.half;
  }

  process(input: Float32Array): Float32Array {
    if (this.length + input.length > this.buffer.length) {
      const grown = new Float32Array(Math.max(this.buffer.length * 2, this.length + input.length));
      grown.set(this.buffer.subarray(0, this.length));
      this.buffer = grown;
    }
    this.buffer.set(input, this.length);
    this.length += input.length;

    const { buffer, half, scale, step } = this;
    const ready = Math.max(0, Math.ceil((this.length - half - this.position) / step));
    const output = new Float32Array(ready);
    let position = this.position;
    for (let n = 0; n < ready; n++) {
      const center = Math.floor(position);
      const fraction = position - center;
      let sum = 0;
      for (let k = -half + 1; k <= half; k++) {
        const t = Math.abs((k - fraction) * scale) * TABLE_STEPS;
        const index = t | 0;
        if (index >= KERNEL.length - 1) continue;
        const low = KERNEL[index] ?? 0;
        sum += (buffer[center + k] ?? 0) * (low + ((KERNEL[index + 1] ?? 0) - low) * (t - index));
      }
      output[n] = sum * scale;
      position += step;
    }

    // keep only what later outputs can still reach
    const consumed = Math.max(0, Math.floor(position) - half);
    buffer.copyWithin(0, consumed, this.length);
    this.length -= consumed;
    this.position = position - consumed;
    return output;
  }
}

/**
 * Samples waiting to be played: the far end arrives over a network in bursts while the sound
 * card asks for a steady trickle. How much is kept waiting, when playing starts and what is
 * skipped is Playout's business (common/playout.ts); more than `limit` waiting means the reader
 * stalled, and everything above the cushion is skipped so the delay does not stay.
 */
export class PlayoutQueue {
  private readonly ring: Float32Array;
  private readIndex = 0;
  private count = 0;
  private readonly playout: Playout;

  constructor(
    limits: PlayoutLimits,
    private readonly limit: number,
  ) {
    this.ring = new Float32Array(limit * 2);
    this.playout = new Playout(limits);
  }

  get size(): number {
    return this.count;
  }

  push(samples: Float32Array): void {
    this.discard(this.playout.pushing(this.count));
    const capacity = this.ring.length;
    // more than the limit at once: only the newest part can ever be played, and the ring has room for no more
    const source = samples.length > this.limit ? samples.subarray(samples.length - this.limit) : samples;
    let writeIndex = (this.readIndex + this.count) % capacity;
    for (let i = 0; i < source.length; i++) {
      this.ring[writeIndex] = source[i] ?? 0;
      writeIndex = writeIndex + 1 === capacity ? 0 : writeIndex + 1;
    }
    this.count += source.length;
    if (this.count > this.limit) this.discard(this.count - Math.min(this.playout.cushion, this.limit));
  }

  /** Fills `out`; silence where nothing is ready. */
  pull(out: Float32Array): void {
    const supply = this.playout.take(out.length, this.count);
    const capacity = this.ring.length;
    let readIndex = this.readIndex;
    for (let i = 0; i < supply; i++) {
      out[i] = this.ring[readIndex] ?? 0;
      readIndex = readIndex + 1 === capacity ? 0 : readIndex + 1;
    }
    this.readIndex = readIndex;
    this.count -= supply;
    if (supply < out.length) out.fill(0, supply);
    else this.discard(this.playout.settle(supply, this.count));
  }

  private discard(samples: number): void {
    const drop = Math.min(samples, this.count);
    this.readIndex = (this.readIndex + drop) % this.ring.length;
    this.count -= drop;
  }
}

/** Float samples in [-1, 1] to S16; anything louder is clipped, not wrapped. */
export function floatToS16(samples: Float32Array, out: Int16Array, offset: number): void {
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i] ?? 0));
    out[offset + i] = Math.round(value < 0 ? value * 32768 : value * 32767);
  }
}
