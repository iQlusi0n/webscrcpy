import { describe, expect, test } from "bun:test";
import { G722Decoder, G722Encoder } from "../../src/common/g722.ts";

/**
 * Two triangle waves and some noise at four loudness steps, in integers only so every machine
 * makes the same samples. The numbers below come from FFmpeg 7 given these samples:
 *   ffmpeg -f s16le -ar 16000 -ac 1 -i in.pcm -c:a g722 -f g722 out.g722
 *   ffmpeg -f g722 -i out.g722 -f s16le -ar 16000 -ac 1 back.pcm
 */
function testSignal(length: number): Int16Array {
  const out = new Int16Array(length);
  const triangle = (i: number, period: number): number => {
    const phase = i % period;
    return (phase < period / 2 ? phase : period - phase) * 4 - period;
  };
  const quieter = [0, 2, 5, 1];
  let seed = 12345;
  for (let i = 0; i < length; i++) {
    seed = (Math.imul(seed, 1103515245) + 12345) | 0;
    const noise = ((seed >>> 16) % 801) - 400;
    const loud = triangle(i, 74) * 160 + triangle(i, 22) * 220 + noise;
    out[i] = loud >> quieter[(i >> 9) % 4]!;
  }
  return out;
}

function hash(values: Iterable<number>): number {
  let sum = 0;
  for (const value of values) sum = (sum * 31 + (value & 0xffff)) >>> 0;
  return sum;
}

const SAMPLES = testSignal(4096);

describe("G.722", () => {
  test("packs two samples into a byte, exactly as FFmpeg's encoder does", () => {
    const packed = new G722Encoder().encode(SAMPLES);
    expect(packed.length).toBe(2048);
    expect([...packed.subarray(0, 16)]).toEqual([41, 132, 32, 132, 32, 132, 4, 139, 14, 21, 30, 186, 31, 94, 156, 153]);
    expect(hash(packed)).toBe(4207138494);
  });

  test("unpacks exactly as FFmpeg's decoder does", () => {
    const unpacked = new G722Decoder().decode(new G722Encoder().encode(SAMPLES));
    expect(unpacked.length).toBe(4096);
    expect([...unpacked.subarray(40, 48)]).toEqual([-1831, -1961, -2474, -2412, -2409, -1625, 325, 1773]);
    expect(hash(unpacked)).toBe(3762232255);
  });

  test("gives the signal back 22 samples late, more than 30 dB above what it got wrong", () => {
    const unpacked = new G722Decoder().decode(new G722Encoder().encode(SAMPLES));
    let signal = 0;
    let error = 0;
    for (let i = 512; i < SAMPLES.length; i++) {
      const sent = SAMPLES[i - 22]!;
      signal += sent * sent;
      error += (sent - unpacked[i]!) ** 2;
    }
    expect(10 * Math.log10(signal / error)).toBeGreaterThan(30);
  });

  test("an odd sample waits for its pair: the bytes do not depend on how the samples were cut up", () => {
    const whole = new G722Encoder().encode(SAMPLES);
    const encoder = new G722Encoder();
    const parts = [0, 333, 334, 334, 1001, 4096].map((start, index, cuts) =>
      encoder.encode(SAMPLES.subarray(start, cuts[index + 1] ?? start)),
    );
    expect(parts.flatMap((part) => [...part])).toEqual([...whole]);
  });
});
