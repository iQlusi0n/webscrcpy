import { describe, expect, test } from "bun:test";
import type { PlayoutLimits } from "../../src/common/playout.ts";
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

/** In bytes. `start` is what must still wait after the first pull; a window is 8 bytes of playing. */
function limits(start: number): PlayoutLimits {
  return { floor: 0, start, ceiling: 32, window: 8, step: 2, pause: 64 };
}

describe("PcmQueue", () => {
  test("hands out what was pushed, in order, across chunk boundaries", () => {
    const queue = new PcmQueue(64, limits(0));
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
    const queue = new PcmQueue(64, limits(0));
    queue.push(bytes(5, 6, 7, 8));
    queue.pull(new Uint8Array(2));
    const out = new Uint8Array(6).fill(0xff);
    expect(queue.pull(out)).toBe(2);
    expect([...out]).toEqual([7, 8, 0, 0, 0, 0]);
  });

  test("plays nothing until its cushion is covered, then in order", () => {
    const queue = new PcmQueue(64, limits(4));
    queue.push(bytes(1, 2, 3, 4));
    const early = new Uint8Array(2).fill(0xff);
    expect(queue.pull(early)).toBe(0);
    expect([...early]).toEqual([0, 0]);
    expect(queue.size).toBe(4);
    queue.push(bytes(5, 6));
    const out = new Uint8Array(2);
    expect(queue.pull(out)).toBe(2);
    expect([...out]).toEqual([1, 2]);
    // waiting for the cushion is not an underrun
    expect(queue.underruns).toBe(0);
  });

  test("running dry while audio keeps coming is counted, and the cushion grows", () => {
    const queue = new PcmQueue(64, limits(4));
    queue.push(bytes(1, 2, 3, 4, 5, 6));
    const out = new Uint8Array(2);
    while (queue.pull(out) === 2);
    queue.push(bytes(7, 8));
    expect(queue.underruns).toBe(1);
    expect(queue.cushion).toBe(6);
  });

  test("over its capacity it falls back to its cushion, newest audio kept", () => {
    const queue = new PcmQueue(8, limits(4));
    queue.push(bytes(1, 2, 3, 4, 5, 6));
    queue.push(bytes(7, 8));
    expect(queue.dropped).toBe(0);
    queue.push(bytes(9, 10));
    expect(queue.dropped).toBe(6);
    expect(queue.size).toBe(4);
    queue.push(bytes(11, 12));
    const out = new Uint8Array(2);
    expect(queue.pull(out)).toBe(2);
    expect([...out]).toEqual([7, 8]);
  });

  test("a reader that stalled does not leave its delay behind", () => {
    const queue = new PcmQueue(64, limits(4));
    const out = new Uint8Array(2);
    // the reader is away for five deliveries, then both run at the same pace for one window
    for (let i = 0; i < 5; i++) queue.push(bytes(i, i));
    for (let i = 5; i < 9; i++) {
      queue.push(bytes(i, i));
      queue.pull(out);
    }
    // what waits is the delay: the cushion again, not what piled up
    expect(queue.size).toBe(4);
    expect(queue.dropped).toBe(6);
    queue.push(bytes(9, 9));
    queue.pull(out);
    expect([...out]).toEqual([7, 7]);
  });

  test("drops whole samples when an odd amount is over", () => {
    const queue = new PcmQueue(4, limits(2));
    queue.push(bytes(1, 2, 3, 4));
    queue.push(bytes(5, 6, 7));
    // 5 bytes over the cushion: 6 go, so the next sample still starts on an even byte
    expect(queue.dropped).toBe(6);
    expect(queue.size).toBe(1);
  });
});
