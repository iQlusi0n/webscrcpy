/**
 * The AudioWorklet's ring-buffer player, as source text. `scripts/build-web.ts` writes it to
 * `AUDIO_WORKLET_FILE` in the bundle directory and the page loads it from there by URL: a blob:
 * URL would need `blob:` in the Content-Security-Policy's `script-src`, which is what the policy
 * exists to keep out. Not imported by the worklet itself, so it may only use what it is given.
 */

export const SAMPLE_RATE = 48000;
/** worklet ring capacity; beyond this the oldest samples are discarded */
const RING_FRAMES = SAMPLE_RATE / 2;
/** when more than this is queued, skip ahead to bound latency */
const MAX_QUEUED_FRAMES = SAMPLE_RATE / 5;

export const AUDIO_WORKLET_FILE = "audio-worklet.js";

export const AUDIO_WORKLET_SOURCE = `
class RingPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.cap = ${RING_FRAMES};
    this.max = ${MAX_QUEUED_FRAMES};
    this.buf = [new Float32Array(this.cap), new Float32Array(this.cap)];
    this.read = 0;
    this.write = 0;
    this.size = 0;
    this.port.onmessage = (e) => this.enqueue(e.data);
  }
  enqueue(planes) {
    const n = planes[0].length;
    if (this.size + n > this.cap) {
      const drop = this.size + n - this.cap;
      this.read = (this.read + drop) % this.cap;
      this.size -= drop;
    }
    for (let c = 0; c < 2; c++) {
      const src = planes[Math.min(c, planes.length - 1)];
      const dst = this.buf[c];
      const first = Math.min(n, this.cap - this.write);
      dst.set(src.subarray(0, first), this.write);
      if (first < n) dst.set(src.subarray(first), 0);
    }
    this.write = (this.write + n) % this.cap;
    this.size += n;
    if (this.size > this.max) {
      const drop = this.size - this.max;
      this.read = (this.read + drop) % this.cap;
      this.size -= drop;
    }
  }
  process(inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const frames = out[0].length;
    const avail = Math.min(frames, this.size);
    for (let c = 0; c < out.length; c++) {
      const dst = out[c];
      const src = this.buf[Math.min(c, 1)];
      let r = this.read;
      for (let i = 0; i < avail; i++) {
        dst[i] = src[r];
        r = r + 1 === this.cap ? 0 : r + 1;
      }
      for (let i = avail; i < frames; i++) dst[i] = 0;
    }
    this.read = (this.read + avail) % this.cap;
    this.size -= avail;
    return true;
  }
}
registerProcessor("ring-player", RingPlayer);
`;
