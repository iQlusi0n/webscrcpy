/**
 * How much audio a playout queue keeps waiting. Call audio crosses two main threads and a
 * network that deliver in bursts, to a sound card that wants a steady trickle: what waits in
 * between is the cushion against a late delivery, and all of it is delay. A fixed cushion is
 * either too long on a quiet LAN or too short on a busy link, so this one follows what it sees:
 *
 *  - it looks at the least that was waiting over each window of playing; anything above the
 *    cushion all that time was never needed and is dropped;
 *  - running dry while more keeps coming means the cushion was too small, and it grows;
 *  - after twenty seconds in which never more than half of it was used, it shrinks by an eighth
 *    (a step at least). Growing is quick and shrinking slow on purpose: a gap is heard, and a
 *    cushion that shrank right after the trouble that grew it would meet the next one too small.
 *
 * A source that stops on purpose (a muted microphone) is not a late delivery: a gap longer than
 * `pause` changes nothing, and what was left waiting from before it is thrown away.
 *
 * The queue also has a capacity, for the reader that stalls. Playing never waits for more than
 * the capacity can hold: with a large cushion and large pulls, cushion plus pull can exceed it,
 * and a queue cut back to less than it needs to start would stay silent for good.
 *
 * Pure bookkeeping in the queue's own unit (bytes or samples); the queues are PcmQueue on the
 * server (callaudio/graph.ts) and PlayoutQueue in the page (stream/callDsp.ts).
 */
export interface PlayoutLimits {
  /** the cushion never shrinks below this */
  floor: number;
  /** the cushion a stream starts with */
  start: number;
  /** nor grows above this */
  ceiling: number;
  /** how much playing one look at the queue covers */
  window: number;
  /** the smallest correction worth making: less than this over the cushion is left alone */
  step: number;
  /** nothing arriving for longer than this is a source that stopped, not one that is late */
  pause: number;
}

const FLOOR_MS = 10;
const START_MS = 40;
const CEILING_MS = 200;
const WINDOW_MS = 2000;
const STEP_MS = 5;
const PAUSE_MS = 500;
/** Calm windows in a row before the cushion shrinks. */
const CALM_WINDOWS = 10;

/** Call audio's limits for a queue that counts `unitsPerSecond` (samples, or bytes of them). */
export function playoutLimits(unitsPerSecond: number): PlayoutLimits {
  const ms = unitsPerSecond / 1000;
  return {
    floor: Math.round(FLOOR_MS * ms),
    start: Math.round(START_MS * ms),
    ceiling: Math.round(CEILING_MS * ms),
    window: Math.round(WINDOW_MS * ms),
    step: Math.round(STEP_MS * ms),
    pause: Math.round(PAUSE_MS * ms),
  };
}

export class Playout {
  private level: number;
  private playing = false;
  private wentDry = false;
  /** played or stood silent since anything last arrived */
  private sincePush = 0;
  private low = Number.POSITIVE_INFINITY;
  private played = 0;
  private calm = 0;
  /** the size of the last pull: what a queue must hold beyond the cushion to serve the next one */
  private lastWanted = 0;
  /** times the queue ran dry with more still coming */
  underruns = 0;

  constructor(
    private readonly limits: PlayoutLimits,
    /** the most the queue may hold; above it the reader has stalled */
    private readonly capacity: number,
  ) {
    this.level = limits.start;
  }

  /** What is kept waiting: playing starts once this is left over after a pull. */
  get cushion(): number {
    return this.level;
  }

  /**
   * Something is about to be added to a queue holding `waiting`. Returns how much of `waiting`
   * to throw away first: all of it when it sat through a pause, nothing otherwise.
   */
  pushing(waiting: number): number {
    const gap = this.sincePush;
    this.sincePush = 0;
    if (this.playing) return 0;
    const wentDry = this.wentDry;
    this.wentDry = false;
    if (gap > this.limits.pause) return waiting;
    if (wentDry) {
      this.underruns += 1;
      // the calm before it does not count towards shrinking what just proved too small
      this.calm = 0;
      this.level = Math.min(this.limits.ceiling, this.level + Math.max(this.limits.step, this.level >> 1));
    }
    return 0;
  }

  /**
   * Something was added and the queue now holds `waiting`. Returns how much to throw away: all
   * but what playing needs to start (or go on) once the queue is over its capacity, else nothing.
   */
  overflow(waiting: number): number {
    return waiting > this.capacity ? waiting - this.startAt(this.lastWanted) : 0;
  }

  /**
   * A reader wants `wanted` and `waiting` is there. Returns how much to hand out: nothing while
   * the cushion fills, else `wanted`, or less when the queue runs dry on this pull.
   */
  take(wanted: number, waiting: number): number {
    this.sincePush += wanted;
    this.lastWanted = wanted;
    if (!this.playing) {
      if (waiting === 0 || waiting < this.startAt(wanted)) return 0;
      this.playing = true;
      this.restartWindow();
    }
    if (waiting >= wanted) return wanted;
    this.playing = false;
    this.wentDry = true;
    return waiting;
  }

  /**
   * After a pull that got all it wanted: `played` went out and `left` still waits. Returns how
   * much of `left` is delay nobody needs, to be dropped now.
   */
  settle(played: number, left: number): number {
    if (!this.playing) return 0;
    if (left < this.low) this.low = left;
    this.played += played;
    if (this.played < this.limits.window) return 0;
    const low = this.low;
    this.restartWindow();
    // more than half the cushion was used: it is earning its delay
    if (low < this.level / 2) {
      this.calm = 0;
      return 0;
    }
    this.calm += 1;
    if (this.calm >= CALM_WINDOWS) {
      this.calm = 0;
      this.level = Math.max(this.limits.floor, this.level - Math.max(this.limits.step, this.level >> 3));
    }
    const excess = low - this.level;
    return excess >= this.limits.step ? excess : 0;
  }

  /** What must be waiting for a pull of `wanted` to start playing: the pull and the cushion, as far as the queue can hold both. */
  private startAt(wanted: number): number {
    return Math.min(this.level + wanted, this.capacity);
  }

  private restartWindow(): void {
    this.low = Number.POSITIVE_INFINITY;
    this.played = 0;
  }
}
