/**
 * ITU-T G.722 at 64 kbit/s: 16 kHz speech in a quarter of the bytes (two S16 samples → one
 * byte). Call audio's compressed form (protocol.ts, CallAudioFrame.G722): the same code packs on
 * one end and unpacks on the other, on the server and in the page alike, so it needs no library
 * on the host and no codec support in the browser.
 *
 * The signal is split into a lower and an upper half band; each is predicted from its own past
 * and only the prediction error is sent, 6 bits for the lower band and 2 for the upper. Both
 * ends run the same predictor on the same codes, so a decoder must see every byte its encoder
 * wrote, in order, from the same starting state: a new encoder goes with a new decoder.
 *
 * Tables and block names (RECONS, UPPOL2, …) are the Recommendation's. Written after Steve
 * Underwood's implementation in spandsp, which he placed in the public domain and which builds
 * on a codec by Chengxiang Lu and Alex Hauptmann (CMU, 1993). Bit-exact with FFmpeg's `g722`
 * (tests/common/g722.test.ts).
 */

const Q6 = Int32Array.of(
  ...[0, 35, 72, 110, 150, 190, 233, 276, 323, 370, 422, 473, 530, 587, 650, 714],
  ...[786, 858, 940, 1023, 1121, 1219, 1339, 1458, 1612, 1765, 1980, 2195, 2557, 2919, 0, 0],
);
const ILN = Int32Array.of(
  ...[0, 63, 62, 31, 30, 29, 28, 27, 26, 25, 24, 23, 22, 21, 20, 19],
  ...[18, 17, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 0],
);
const ILP = Int32Array.of(
  ...[0, 61, 60, 59, 58, 57, 56, 55, 54, 53, 52, 51, 50, 49, 48, 47],
  ...[46, 45, 44, 43, 42, 41, 40, 39, 38, 37, 36, 35, 34, 33, 32, 0],
);
const WL = Int32Array.of(-60, -30, 58, 172, 334, 538, 1198, 3042);
const RL42 = Int32Array.of(0, 7, 6, 5, 4, 3, 2, 1, 7, 6, 5, 4, 3, 2, 1, 0);
const ILB = Int32Array.of(
  ...[2048, 2093, 2139, 2186, 2233, 2282, 2332, 2383, 2435, 2489, 2543, 2599, 2656, 2714, 2774, 2834],
  ...[2896, 2960, 3025, 3091, 3158, 3228, 3298, 3371, 3444, 3520, 3597, 3676, 3756, 3838, 3922, 4008],
);
const QM4 = Int32Array.of(
  ...[0, -20456, -12896, -8968, -6288, -4240, -2584, -1200],
  ...[20456, 12896, 8968, 6288, 4240, 2584, 1200, 0],
);
const QM6 = Int32Array.of(
  ...[-136, -136, -136, -136, -24808, -21904, -19008, -16704],
  ...[-14984, -13512, -12280, -11192, -10232, -9360, -8576, -7856],
  ...[-7192, -6576, -6000, -5456, -4944, -4464, -4008, -3576],
  ...[-3168, -2776, -2400, -2032, -1688, -1360, -1040, -728],
  ...[24808, 21904, 19008, 16704, 14984, 13512, 12280, 11192],
  ...[10232, 9360, 8576, 7856, 7192, 6576, 6000, 5456],
  ...[4944, 4464, 4008, 3576, 3168, 2776, 2400, 2032],
  ...[1688, 1360, 1040, 728, 432, 136, -432, -136],
);
const QM2 = Int32Array.of(-7408, -1616, 7408, 1616);
const IHN = Int32Array.of(0, 1, 0);
const IHP = Int32Array.of(0, 3, 2);
const WH = Int32Array.of(0, -214, 798);
const RH2 = Int32Array.of(2, 1, 2, 1);
/** One half of the 24-tap filter that splits and joins the two bands; the other half is its mirror. */
const QMF = Int32Array.of(3, -11, 12, 32, -210, 951, 3876, -805, 362, -156, 53, -11);
const QMF_TAPS = 24;

interface BandShape {
  /** the quantizer's step scale before any code */
  det: number;
  nbMax: number;
  scaleShift: number;
}
const LOW_BAND: BandShape = { det: 32, nbMax: 18432, scaleShift: 8 };
const HIGH_BAND: BandShape = { det: 8, nbMax: 22528, scaleShift: 10 };
/** QUANTH: the one decision level of the upper band's 2-bit quantizer */
const HIGH_THRESHOLD = 564;

function saturate(value: number): number {
  if (value > 32767) return 32767;
  return value < -32768 ? -32768 : value;
}

function limit(value: number): number {
  if (value > 16383) return 16383;
  return value < -16384 ? -16384 : value;
}

/** One band's adaptive predictor and quantizer scale: the state both ends keep in step. */
class Band {
  /** the prediction of the next sample */
  s = 0;
  private sz = 0;
  private r1 = 0;
  private r2 = 0;
  private p1 = 0;
  private p2 = 0;
  private a1 = 0;
  private a2 = 0;
  /** past quantized differences and the zero-predictor coefficients that go with them; index 0 is not used */
  private readonly d = new Int32Array(7);
  private readonly b = new Int32Array(7);
  private nb = 0;
  /** the quantizer's step scale */
  det: number;

  constructor(private readonly shape: BandShape) {
    this.det = shape.det;
  }

  /** Blocks 3L/3H: adapts the quantizer's scale to the code just sent or received. */
  adapt(logStep: number): void {
    let nb = ((this.nb * 127) >> 7) + logStep;
    if (nb < 0) nb = 0;
    else if (nb > this.shape.nbMax) nb = this.shape.nbMax;
    this.nb = nb;
    const mantissa = ILB[(nb >> 6) & 31] ?? 0;
    const shift = this.shape.scaleShift - (nb >> 11);
    this.det = (shift < 0 ? mantissa << -shift : mantissa >> shift) << 2;
  }

  /** Block 4: takes in the quantized difference `diff` and predicts the next sample. */
  update(diff: number): void {
    const { d, b } = this;
    // RECONS, PARREC
    const r0 = saturate(this.s + diff);
    const p0 = saturate(this.sz + diff);
    // UPPOL2
    const sign0 = p0 >> 15;
    const sameAsLast = sign0 === this.p1 >> 15;
    const quadrupled = saturate(this.a1 << 2);
    let wd2 = sameAsLast ? -quadrupled : quadrupled;
    if (wd2 > 32767) wd2 = 32767;
    let a2 = (wd2 >> 7) + (sign0 === this.p2 >> 15 ? 128 : -128) + ((this.a2 * 32512) >> 15);
    if (a2 > 12288) a2 = 12288;
    else if (a2 < -12288) a2 = -12288;
    // UPPOL1
    let a1 = saturate((sameAsLast ? 192 : -192) + ((this.a1 * 32640) >> 15));
    const bound = saturate(15360 - a2);
    if (a1 > bound) a1 = bound;
    else if (a1 < -bound) a1 = -bound;
    // UPZERO
    const nudge = diff === 0 ? 0 : 128;
    const diffSign = diff >> 15;
    for (let i = 1; i < 7; i++) {
      const leaked = ((b[i] ?? 0) * 32640) >> 15;
      b[i] = saturate(((d[i] ?? 0) >> 15 === diffSign ? nudge : -nudge) + leaked);
    }
    // DELAYA
    for (let i = 6; i > 1; i--) d[i] = d[i - 1] ?? 0;
    d[1] = diff;
    this.r2 = this.r1;
    this.r1 = r0;
    this.p2 = this.p1;
    this.p1 = p0;
    this.a1 = a1;
    this.a2 = a2;
    // FILTEP
    const sp = saturate(((a1 * saturate(r0 + r0)) >> 15) + ((a2 * saturate(this.r2 + this.r2)) >> 15));
    // FILTEZ
    let sz = 0;
    for (let i = 6; i > 0; i--) sz += ((b[i] ?? 0) * saturate((d[i] ?? 0) * 2)) >> 15;
    this.sz = saturate(sz);
    // PREDIC
    this.s = saturate(sp + this.sz);
  }
}

/** S16 samples at 16 kHz in, one byte out for every two. */
export class G722Encoder {
  private readonly low = new Band(LOW_BAND);
  private readonly high = new Band(HIGH_BAND);
  private readonly history = new Int32Array(QMF_TAPS);
  /** a sample still waiting for the one that completes its pair */
  private pending: number | undefined;

  /** Any number of samples; an odd one out is kept for the next call. */
  encode(samples: Int16Array): Uint8Array {
    const { low, high, history } = this;
    const held = this.pending;
    const out = new Uint8Array((samples.length + (held === undefined ? 0 : 1)) >> 1);
    let at = 0;
    for (let n = 0; n < out.length; n++) {
      history.copyWithin(0, 2);
      history[22] = n === 0 && held !== undefined ? held : (samples[at++] ?? 0);
      history[23] = samples[at++] ?? 0;
      let sumOdd = 0;
      let sumEven = 0;
      for (let i = 0; i < 12; i++) {
        sumOdd += (history[2 * i] ?? 0) * (QMF[i] ?? 0);
        sumEven += (history[2 * i + 1] ?? 0) * (QMF[11 - i] ?? 0);
      }
      // lower band: SUBTRA, QUANTL, INVQAL, LOGSCL + SCALEL
      const el = saturate(((sumEven + sumOdd) >> 14) - low.s);
      const magnitude = el >= 0 ? el : -(el + 1);
      let level = 1;
      while (level < 30 && magnitude >= ((Q6[level] ?? 0) * low.det) >> 12) level++;
      const ilow = (el < 0 ? ILN[level] : ILP[level]) ?? 0;
      const ril = ilow >> 2;
      const dlow = (low.det * (QM4[ril] ?? 0)) >> 15;
      low.adapt(WL[RL42[ril] ?? 0] ?? 0);
      low.update(dlow);
      // upper band: SUBTRA, QUANTH, INVQAH, LOGSCH + SCALEH
      const eh = saturate(((sumEven - sumOdd) >> 14) - high.s);
      const mih = (eh >= 0 ? eh : -(eh + 1)) >= (HIGH_THRESHOLD * high.det) >> 12 ? 2 : 1;
      const ihigh = (eh < 0 ? IHN[mih] : IHP[mih]) ?? 0;
      const dhigh = (high.det * (QM2[ihigh] ?? 0)) >> 15;
      high.adapt(WH[RH2[ihigh] ?? 0] ?? 0);
      high.update(dhigh);
      out[n] = (ihigh << 6) | ilow;
    }
    if (at < samples.length) this.pending = samples[at];
    else if (out.length > 0) this.pending = undefined;
    return out;
  }
}

/** One byte in, two S16 samples at 16 kHz out. */
export class G722Decoder {
  private readonly low = new Band(LOW_BAND);
  private readonly high = new Band(HIGH_BAND);
  private readonly history = new Int32Array(QMF_TAPS);

  decode(bytes: Uint8Array): Int16Array {
    const { low, high, history } = this;
    const out = new Int16Array(bytes.length * 2);
    for (let n = 0; n < bytes.length; n++) {
      const code = bytes[n] ?? 0;
      const ilow = code & 0x3f;
      const ihigh = code >> 6;
      // lower band: INVQBL + RECONS + LIMIT for the output, INVQAL for the predictor
      const rlow = limit(low.s + ((low.det * (QM6[ilow] ?? 0)) >> 15));
      const ril = ilow >> 2;
      const dlow = (low.det * (QM4[ril] ?? 0)) >> 15;
      low.adapt(WL[RL42[ril] ?? 0] ?? 0);
      low.update(dlow);
      // upper band
      const dhigh = (high.det * (QM2[ihigh] ?? 0)) >> 15;
      const rhigh = limit(dhigh + high.s);
      high.adapt(WH[RH2[ihigh] ?? 0] ?? 0);
      high.update(dhigh);
      // the receive filter joins the bands
      history.copyWithin(0, 2);
      history[22] = rlow + rhigh;
      history[23] = rlow - rhigh;
      let first = 0;
      let second = 0;
      for (let i = 0; i < 12; i++) {
        second += (history[2 * i] ?? 0) * (QMF[i] ?? 0);
        first += (history[2 * i + 1] ?? 0) * (QMF[11 - i] ?? 0);
      }
      out[2 * n] = saturate(first >> 11);
      out[2 * n + 1] = saturate(second >> 11);
    }
    return out;
  }
}
