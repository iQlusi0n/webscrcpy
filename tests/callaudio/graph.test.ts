import { describe, expect, test } from "bun:test";
import { monoS16FormatPod, PcmQueue } from "../../src/server/callaudio/graph.ts";

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const bytes = (...values: number[]): Uint8Array => Uint8Array.from(values);

describe("monoS16FormatPod", () => {
  // Printed by a C program built against PipeWire 1.4.2's headers:
  //   struct spa_audio_info_raw info = SPA_AUDIO_INFO_RAW_INIT(.format = SPA_AUDIO_FORMAT_S16_LE, .rate = R, .channels = 1);
  //   info.position[0] = SPA_AUDIO_CHANNEL_MONO;
  //   spa_format_audio_raw_build(&builder, SPA_PARAM_EnumFormat, &info);
  const fromC = (rateLe: string): string =>
    [
      "a00000000f000000" + "0300040003000000",
      "0100000000000000" + "0400000003000000" + "0100000000000000",
      "0200000000000000" + "0400000003000000" + "0100000000000000",
      "0100010000000000" + "0400000003000000" + "0301000000000000",
      `03000100000000000400000004000000${rateLe}00000000`,
      "0400010000000000" + "0400000004000000" + "0100000000000000",
      "0500010000000000" + "0c0000000d000000" + "0400000003000000" + "0200000000000000",
    ].join("");

  test("matches what spa_format_audio_raw_build writes at 16 kHz", () => {
    expect(hex(monoS16FormatPod(16000))).toBe(fromC("803e0000"));
  });

  test("matches what spa_format_audio_raw_build writes at 48 kHz", () => {
    expect(hex(monoS16FormatPod(48000))).toBe(fromC("80bb0000"));
  });
});

describe("PcmQueue", () => {
  test("hands out what was pushed, in order, across chunk boundaries", () => {
    const queue = new PcmQueue(64, 0);
    queue.push(bytes(1, 2, 3, 4));
    queue.push(bytes(5, 6));
    const first = new Uint8Array(3);
    const second = new Uint8Array(3);
    expect(queue.pull(first)).toBe(3);
    expect(queue.pull(second)).toBe(3);
    expect([...first, ...second]).toEqual([1, 2, 3, 4, 5, 6]);
    expect(queue.size).toBe(0);
  });

  test("pads with silence when it runs dry, over whatever the buffer held before", () => {
    const queue = new PcmQueue(64, 0);
    queue.push(bytes(7, 8));
    const out = new Uint8Array(6).fill(0xff);
    expect(queue.pull(out)).toBe(2);
    expect([...out]).toEqual([7, 8, 0, 0, 0, 0]);
    expect(queue.underruns).toBe(1);
  });

  test("plays nothing until the priming amount is waiting, then everything", () => {
    const queue = new PcmQueue(64, 4);
    queue.push(bytes(1, 2));
    const early = new Uint8Array(2).fill(0xff);
    expect(queue.pull(early)).toBe(0);
    expect([...early]).toEqual([0, 0]);
    expect(queue.size).toBe(2);
    queue.push(bytes(3, 4));
    const out = new Uint8Array(4);
    expect(queue.pull(out)).toBe(4);
    expect([...out]).toEqual([1, 2, 3, 4]);
    // waiting for the priming amount is not an underrun
    expect(queue.underruns).toBe(0);
  });

  test("primes again after running dry", () => {
    const queue = new PcmQueue(64, 4);
    queue.push(bytes(1, 2, 3, 4));
    queue.pull(new Uint8Array(6));
    expect(queue.underruns).toBe(1);
    queue.push(bytes(5, 6));
    const out = new Uint8Array(2).fill(0xff);
    expect(queue.pull(out)).toBe(0);
    expect([...out]).toEqual([0, 0]);
    queue.push(bytes(7, 8));
    expect(queue.pull(out)).toBe(2);
    expect([...out]).toEqual([5, 6]);
  });

  test("over its capacity it falls back to the priming amount, newest audio kept", () => {
    const queue = new PcmQueue(8, 4);
    queue.push(bytes(1, 2, 3, 4, 5, 6));
    queue.push(bytes(7, 8));
    expect(queue.dropped).toBe(0);
    queue.push(bytes(9, 10));
    expect(queue.dropped).toBe(6);
    expect(queue.size).toBe(4);
    const out = new Uint8Array(4);
    expect(queue.pull(out)).toBe(4);
    expect([...out]).toEqual([7, 8, 9, 10]);
  });

  test("a reader that stalled does not leave the queue full for good", () => {
    const queue = new PcmQueue(16, 4);
    const out = new Uint8Array(2);
    // the reader is away for nine pushes, then both run at the same pace
    for (let i = 0; i < 9; i++) queue.push(bytes(i, i));
    for (let i = 9; i < 20; i++) {
      queue.push(bytes(i, i));
      queue.pull(out);
    }
    // what waits is the delay: the priming amount again, not the capacity
    expect(queue.size).toBe(4);
    expect([...out]).toEqual([17, 17]);
  });

  test("drops whole samples when an odd amount is over", () => {
    const queue = new PcmQueue(4, 2);
    queue.push(bytes(1, 2, 3, 4));
    queue.push(bytes(5, 6, 7));
    // 5 bytes over the priming amount: 6 go, so the next sample still starts on an even byte
    expect(queue.dropped).toBe(6);
    expect(queue.size).toBe(1);
  });
});
