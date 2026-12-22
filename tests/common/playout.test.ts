import { describe, expect, test } from "bun:test";
import { Playout, type PlayoutLimits, playoutLimits } from "../../src/common/playout.ts";

const LIMITS: PlayoutLimits = { floor: 2, start: 4, ceiling: 16, window: 20, step: 2, pause: 30 };

interface ModelQueue {
  playout: Playout;
  waiting(): number;
  push(amount: number): void;
  /** returns what was handed out */
  pull(wanted: number): number;
}

/** A queue reduced to its count, driven the way PcmQueue and PlayoutQueue drive a Playout. */
function queue(limits: PlayoutLimits = LIMITS, capacity = 1000): ModelQueue {
  const playout = new Playout(limits, capacity);
  let waiting = 0;
  return {
    playout,
    waiting: () => waiting,
    push(amount: number): void {
      waiting -= playout.pushing(waiting);
      waiting += amount;
      waiting -= playout.overflow(waiting);
    },
    pull(wanted: number): number {
      const got = playout.take(wanted, waiting);
      waiting -= got;
      if (got === wanted) waiting -= playout.settle(got, waiting);
      return got;
    },
  };
}

/** `rounds` times: one delivery, one pull of the same size. */
function steady(q: ModelQueue, rounds: number): void {
  for (let i = 0; i < rounds; i++) {
    q.push(2);
    q.pull(2);
  }
}

describe("Playout", () => {
  test("plays once the cushion would still be there after the pull", () => {
    const q = queue();
    q.push(4);
    expect(q.pull(2)).toBe(0);
    q.push(2);
    expect(q.pull(2)).toBe(2);
    expect(q.waiting()).toBe(4);
  });

  test("what stayed above the cushion for a whole window is dropped", () => {
    const q = queue();
    q.push(18);
    steady(q, 9);
    // nine pulls are not a window yet
    expect(q.waiting()).toBe(18);
    steady(q, 1);
    expect(q.waiting()).toBe(4);
  });

  test("less than a step above the cushion is left alone", () => {
    const q = queue();
    q.push(5);
    steady(q, 40);
    expect(q.waiting()).toBe(5);
  });

  test("running dry while more keeps coming grows the cushion", () => {
    const q = queue();
    q.push(6);
    expect(q.pull(2)).toBe(2);
    expect(q.pull(2)).toBe(2);
    expect(q.pull(2)).toBe(2);
    expect(q.pull(2)).toBe(0);
    q.push(2);
    expect(q.playout.underruns).toBe(1);
    expect(q.playout.cushion).toBe(6);
    // and playing waits for the new cushion
    q.push(4);
    expect(q.pull(2)).toBe(0);
    q.push(2);
    expect(q.pull(2)).toBe(2);
  });

  test("a pull that empties the queue hands out what is left before the silence", () => {
    const q = queue();
    q.push(7);
    expect(q.pull(2)).toBe(2);
    expect(q.pull(2)).toBe(2);
    expect(q.pull(2)).toBe(2);
    expect(q.pull(2)).toBe(1);
  });

  test("the cushion stops growing at its ceiling", () => {
    const q = queue();
    // every delivery is just enough to start on, and the next one comes too late
    for (let round = 0; round < 12; round++) {
      q.push(q.playout.cushion + 2);
      while (q.pull(2) === 2);
    }
    expect(q.playout.cushion).toBe(16);
  });

  test("a source that stopped is not a late one: the cushion stays as it was", () => {
    const q = queue();
    q.push(6);
    while (q.pull(2) === 2);
    // nothing for longer than a pause: a muted microphone
    for (let i = 0; i < 20; i++) expect(q.pull(2)).toBe(0);
    q.push(6);
    expect(q.playout.underruns).toBe(0);
    expect(q.playout.cushion).toBe(4);
    expect(q.pull(2)).toBe(2);
  });

  test("what was left waiting when the source stopped is not played when it starts again", () => {
    const q = queue();
    q.push(6);
    while (q.pull(2) === 2);
    // the last bit before the pause: too little to start playing on
    q.push(2);
    for (let i = 0; i < 20; i++) expect(q.pull(2)).toBe(0);
    q.push(2);
    expect(q.waiting()).toBe(2);
  });

  test("after a long calm the cushion shrinks by a step, down to its floor", () => {
    const q = queue();
    q.push(6);
    // 9 windows: not long enough
    steady(q, 90);
    expect(q.playout.cushion).toBe(4);
    steady(q, 10);
    expect(q.playout.cushion).toBe(2);
    expect(q.waiting()).toBe(2);
    steady(q, 600);
    expect(q.playout.cushion).toBe(2);
  });

  test("a large cushion comes down by an eighth at a time, and the queue with it", () => {
    const q = queue({ ...LIMITS, start: 64, ceiling: 64 });
    q.push(66);
    steady(q, 100);
    expect(q.playout.cushion).toBe(56);
    expect(q.waiting()).toBe(56);
    steady(q, 100);
    expect(q.playout.cushion).toBe(49);
  });

  test("a dry run starts the calm count again: what just proved too small does not shrink at once", () => {
    const q = queue();
    q.push(6);
    // nine calm windows, one short of shrinking
    steady(q, 90);
    while (q.pull(2) === 2);
    q.push(2);
    expect(q.playout.cushion).toBe(6);
    q.push(6);
    steady(q, 90);
    expect(q.playout.cushion).toBe(6);
    steady(q, 10);
    expect(q.playout.cushion).toBe(4);
  });

  test("over its capacity the queue keeps what the next pull and the cushion need", () => {
    const q = queue(LIMITS, 20);
    q.push(6);
    expect(q.pull(2)).toBe(2);
    // the reader is away
    q.push(30);
    expect(q.waiting()).toBe(6);
    expect(q.pull(2)).toBe(2);
  });

  test("a cushion and a pull that together exceed the capacity do not keep the queue silent", () => {
    // deliveries of 5 into a queue of 20, pulls of 8, and a cushion grown to its ceiling of 16
    const q = queue({ ...LIMITS, start: 16 }, 20);
    let played = 0;
    for (let round = 0; round < 40; round++) {
      q.push(5);
      if (round % 2 === 1) played += q.pull(8);
    }
    expect(played).toBeGreaterThan(100);
  });

  test("a cushion that is being used does not shrink", () => {
    const q = queue();
    q.push(6);
    for (let window = 0; window < 40; window++) {
      steady(q, 6);
      // one delivery comes three pulls late and brings what was missed: the queue is down to nothing, but not dry
      q.pull(2);
      q.pull(2);
      q.pull(2);
      q.push(8);
      q.pull(2);
    }
    expect(q.playout.underruns).toBe(0);
    expect(q.playout.cushion).toBe(4);
  });

  test("call audio's limits: 10 to 200 ms kept waiting, 40 ms to start with", () => {
    const limits = playoutLimits(48000);
    expect(limits.floor).toBe(480);
    expect(limits.start).toBe(1920);
    expect(limits.ceiling).toBe(9600);
  });
});
