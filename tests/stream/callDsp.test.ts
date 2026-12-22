import { describe, expect, test } from "bun:test";
import { floatToS16, PlayoutQueue, Resampler } from "../../src/app/stream/callDsp.ts";
import type { PlayoutLimits } from "../../src/common/playout.ts";

function tone(frequency: number, rate: number, samples: number, amplitude = 0.5): Float32Array {
  const out = new Float32Array(samples);
  for (let i = 0; i < samples; i++) out[i] = amplitude * Math.sin((2 * Math.PI * frequency * i) / rate);
  return out;
}

/**
 * Amplitude of the `frequency` component, and of everything else, over the settled part of
 * `signal`. The window is a whole number of 10 ms spans (whole periods for the frequencies and
 * rates used here), or the tone itself would leak into "everything else".
 */
function analyse(signal: Float32Array, frequency: number, rate: number): { tone: number; rest: number } {
  const span = rate / 100;
  const from = Math.floor(signal.length * 0.1);
  const to = from + Math.floor((signal.length * 0.8) / span) * span;
  let re = 0;
  let im = 0;
  let power = 0;
  for (let i = from; i < to; i++) {
    const value = signal[i] ?? 0;
    re += value * Math.cos((2 * Math.PI * frequency * i) / rate);
    im += value * Math.sin((2 * Math.PI * frequency * i) / rate);
    power += value * value;
  }
  const n = to - from;
  const tonePower = (2 * (re * re + im * im)) / (n * n);
  return { tone: Math.sqrt(2 * tonePower), rest: Math.sqrt(Math.max(0, 2 * (power / n - tonePower))) };
}

const RATES: Array<[number, number]> = [
  [48000, 16000],
  [44100, 16000],
  [16000, 48000],
  [16000, 44100],
];

describe("Resampler", () => {
  test.each(RATES)("%d → %d Hz keeps a 1 kHz tone at its level and adds nothing else", (from, to) => {
    const output = new Resampler(from, to).process(tone(1000, from, from));
    expect(Math.abs(output.length - to)).toBeLessThan(to * 0.01);
    const { tone: level, rest } = analyse(output, 1000, to);
    expect(level).toBeCloseTo(0.5, 2);
    expect(rest).toBeLessThan(0.002);
  });

  test("removes what the lower rate cannot carry instead of folding it into the call", () => {
    // 10 kHz is above the 8 kHz a 16 kHz stream can hold; unfiltered it would come out as 6 kHz
    const output = new Resampler(48000, 16000).process(tone(10000, 48000, 48000));
    const { tone: alias, rest } = analyse(output, 6000, 16000);
    expect(alias).toBeLessThan(0.002);
    expect(rest).toBeLessThan(0.002);
  });

  test("gives the same samples whether fed whole or in the 128-sample blocks a worklet gets", () => {
    const input = tone(700, 48000, 9600);
    const whole = new Resampler(48000, 16000).process(input);
    const streaming = new Resampler(48000, 16000);
    const pieces: number[] = [];
    for (let at = 0; at < input.length; at += 128) pieces.push(...streaming.process(input.subarray(at, at + 128)));
    expect(pieces.length).toBe(whole.length);
    expect(Math.max(...pieces.map((value, i) => Math.abs(value - (whole[i] ?? 0))))).toBeLessThan(1e-6);
  });
});

describe("PlayoutQueue", () => {
  const block = (...values: number[]): Float32Array => Float32Array.from(values);
  const pull = (queue: PlayoutQueue, n: number): number[] => {
    const out = new Float32Array(n).fill(9);
    queue.pull(out);
    return [...out];
  };

  /** In samples. `start` is what must still wait after the first pull. */
  const limits = (start: number): PlayoutLimits => ({ floor: 0, start, ceiling: 32, window: 8, step: 2, pause: 64 });

  test("plays nothing until its cushion is covered, then in order", () => {
    const queue = new PlayoutQueue(limits(2), 8);
    queue.push(block(1, 2));
    expect(pull(queue, 2)).toEqual([0, 0]);
    queue.push(block(3, 4));
    expect(pull(queue, 2)).toEqual([1, 2]);
    expect(pull(queue, 1)).toEqual([3]);
  });

  test("pads with silence when it runs dry, and then waits for a larger cushion", () => {
    const queue = new PlayoutQueue(limits(0), 8);
    queue.push(block(1, 2, 3));
    expect(pull(queue, 2)).toEqual([1, 2]);
    expect(pull(queue, 2)).toEqual([3, 0]);
    queue.push(block(4));
    expect(pull(queue, 1)).toEqual([0]);
    queue.push(block(5, 6));
    expect(pull(queue, 1)).toEqual([4]);
  });

  test("skips ahead to its cushion when it has fallen behind", () => {
    const queue = new PlayoutQueue(limits(2), 4);
    queue.push(block(1, 2, 3, 4));
    queue.push(block(5, 6));
    expect(queue.size).toBe(2);
    queue.push(block(7, 8));
    expect(pull(queue, 2)).toEqual([5, 6]);
  });

  test("of more at once than it may hold, only the newest is played", () => {
    const queue = new PlayoutQueue(limits(0), 4);
    queue.push(block(1, 2, 3, 4, 5, 6, 7, 8, 9, 10));
    expect(pull(queue, 4)).toEqual([7, 8, 9, 10]);
  });

  test("wraps around its storage without mixing old and new samples", () => {
    const queue = new PlayoutQueue(limits(0), 4);
    for (let round = 0; round < 5; round++) {
      queue.push(block(round, round + 0.5, round + 0.25));
      expect(pull(queue, 3)).toEqual([round, round + 0.5, round + 0.25]);
    }
  });
});

describe("floatToS16", () => {
  test("scales to the full range and clips what is louder", () => {
    const out = new Int16Array(6);
    floatToS16(Float32Array.from([0, 0.5, 1, -1, 1.7, -3]), out, 1);
    expect([...out]).toEqual([0, 0, 16384, 32767, -32768, 32767]);
  });
});
