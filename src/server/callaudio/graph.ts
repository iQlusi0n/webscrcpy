/**
 * What the call-audio session needs from the host's audio graph, and the pure pieces that go
 * with it. The implementation is pipewire.ts (bun:ffi), reached through a worker thread
 * (workerGraph.ts); this file must stay free of both so the session and its tests never load a
 * native library.
 */

/** An object announced by the graph: an audio node, or a device (a Bluetooth peer is one). */
export interface GraphObject {
  id: number;
  kind: "node" | "device";
  props: Record<string, string>;
}

export interface GraphListener {
  /** Connected to the audio daemon, whose library version this is; its objects are announced next. */
  ready(version: string): void;
  added(object: GraphObject): void;
  removed(id: number): void;
  /** The daemon could not be reached or the connection is gone; the graph must be closed, and may be opened anew. */
  lost(reason: string): void;
}

export interface StreamOptions {
  /** `node.name` of the node to link to; the stream never moves to another one */
  target: string;
  rate: number;
  /** shown in the host's audio tools */
  name: string;
  /** Called once when the stream could not be opened or ends, for any reason other than `close()`. */
  onEnd(reason: string): void;
}

export interface CaptureOptions extends StreamOptions {
  /** mono S16LE at `rate`; the buffer is the callee's to keep */
  onPcm(pcm: Uint8Array): void;
}

export interface CaptureStream {
  close(): void;
}

export interface PlaybackStream {
  /** mono S16LE at the stream's rate; silence is played whenever nothing is queued */
  write(pcm: Uint8Array): void;
  close(): void;
}

export interface Graph {
  capture(options: CaptureOptions): CaptureStream;
  playback(options: StreamOptions): PlaybackStream;
  close(): void;
}

/**
 * Starts connecting. Success is `listener.ready`, failure `listener.lost` with a message fit
 * for the user; a connector that finds out at once may throw that message instead.
 */
export type GraphConnector = (listener: GraphListener) => Graph;

export const BYTES_PER_SAMPLE = 2;

// SPA type ids (spa/utils/type.h, spa/param/param.h, spa/param/format.h, spa/param/audio/raw.h)
const SPA_TYPE_ID = 3;
const SPA_TYPE_INT = 4;
const SPA_TYPE_ARRAY = 13;
const SPA_TYPE_OBJECT = 15;
const SPA_TYPE_OBJECT_FORMAT = 0x40003;
const SPA_PARAM_ENUM_FORMAT = 3;
const SPA_FORMAT_MEDIA_TYPE = 1;
const SPA_FORMAT_MEDIA_SUBTYPE = 2;
const SPA_FORMAT_AUDIO_FORMAT = 0x10001;
const SPA_FORMAT_AUDIO_RATE = 0x10003;
const SPA_FORMAT_AUDIO_CHANNELS = 0x10004;
const SPA_FORMAT_AUDIO_POSITION = 0x10005;
const SPA_MEDIA_TYPE_AUDIO = 1;
const SPA_MEDIA_SUBTYPE_RAW = 1;
const SPA_AUDIO_FORMAT_S16_LE = 0x103;
const SPA_AUDIO_CHANNEL_MONO = 2;

const POD_HEADER = 8;
const PROP_HEADER = 8;
/** a property holding one 4-byte value: key, flags, pod header, value, padding to 8 */
const SCALAR_PROP = PROP_HEADER + POD_HEADER + 8;
/** the position property: an array pod with one Id child */
const POSITION_PROP = PROP_HEADER + POD_HEADER + 16;
const FORMAT_POD_BYTES = POD_HEADER + 8 + 5 * SCALAR_PROP + POSITION_PROP;

/**
 * The format parameter for a mono S16LE stream, as `spa_format_audio_raw_build` lays it out.
 * PipeWire builds this with header-only helpers that a library call cannot reach, so the bytes
 * are written here and pinned against the C output in tests/callaudio/graph.test.ts.
 */
export function monoS16FormatPod(rate: number): Uint8Array {
  const buffer = new ArrayBuffer(FORMAT_POD_BYTES);
  const view = new DataView(buffer);
  let at = 0;
  const u32 = (value: number): void => {
    view.setUint32(at, value, true);
    at += 4;
  };
  const scalar = (key: number, type: number, value: number): void => {
    u32(key);
    u32(0);
    u32(4);
    u32(type);
    u32(value);
    u32(0);
  };
  u32(FORMAT_POD_BYTES - POD_HEADER);
  u32(SPA_TYPE_OBJECT);
  u32(SPA_TYPE_OBJECT_FORMAT);
  u32(SPA_PARAM_ENUM_FORMAT);
  scalar(SPA_FORMAT_MEDIA_TYPE, SPA_TYPE_ID, SPA_MEDIA_TYPE_AUDIO);
  scalar(SPA_FORMAT_MEDIA_SUBTYPE, SPA_TYPE_ID, SPA_MEDIA_SUBTYPE_RAW);
  scalar(SPA_FORMAT_AUDIO_FORMAT, SPA_TYPE_ID, SPA_AUDIO_FORMAT_S16_LE);
  scalar(SPA_FORMAT_AUDIO_RATE, SPA_TYPE_INT, rate);
  scalar(SPA_FORMAT_AUDIO_CHANNELS, SPA_TYPE_INT, 1);
  u32(SPA_FORMAT_AUDIO_POSITION);
  u32(0);
  u32(12);
  u32(SPA_TYPE_ARRAY);
  u32(4);
  u32(SPA_TYPE_ID);
  u32(SPA_AUDIO_CHANNEL_MONO);
  u32(0);
  return new Uint8Array(buffer);
}

/**
 * Bytes waiting to be played: a jitter buffer. The writer and the reader run on different
 * clocks and neither is punctual, so playing starts only once `prime` bytes are waiting, and
 * starts over after the queue has run dry; until then the reader gets silence. Bounded the other
 * way too: with more than `capacity` waiting, all but the newest `prime` bytes are dropped, so a
 * writer that runs fast or a reader that stalled costs one jump, not a delay that stays for the
 * rest of the call.
 */
export class PcmQueue {
  private readonly chunks: Uint8Array[] = [];
  private headOffset = 0;
  private queued = 0;
  private primed = false;
  /** bytes dropped because the queue was full */
  dropped = 0;
  /** times the queue ran dry while playing */
  underruns = 0;

  constructor(
    private readonly capacity: number,
    private readonly prime: number,
  ) {}

  get size(): number {
    return this.queued;
  }

  push(pcm: Uint8Array): void {
    if (pcm.length === 0) return;
    this.chunks.push(pcm);
    this.queued += pcm.length;
    if (this.queued <= this.capacity) return;
    const excess = this.queued - Math.min(this.prime, this.capacity);
    // whole samples only, or everything after would be shifted by a byte
    const drop = excess + (excess % BYTES_PER_SAMPLE);
    this.dropped += Math.min(drop, this.queued);
    this.skip(drop);
  }

  /** Fills `out` from the queue and zeroes whatever the queue could not supply. Returns the bytes supplied. */
  pull(out: Uint8Array): number {
    if (!this.primed) {
      if (this.queued < this.prime || this.queued === 0) {
        out.fill(0);
        return 0;
      }
      this.primed = true;
    }
    let written = 0;
    while (written < out.length) {
      const head = this.chunks[0];
      if (!head) break;
      const take = Math.min(head.length - this.headOffset, out.length - written);
      out.set(head.subarray(this.headOffset, this.headOffset + take), written);
      written += take;
      this.advance(head, take);
    }
    if (written < out.length) {
      out.fill(0, written);
      this.primed = false;
      this.underruns++;
    }
    return written;
  }

  private skip(bytes: number): void {
    let left = Math.min(bytes, this.queued);
    while (left > 0) {
      const head = this.chunks[0];
      if (!head) break;
      const take = Math.min(head.length - this.headOffset, left);
      left -= take;
      this.advance(head, take);
    }
  }

  private advance(head: Uint8Array, bytes: number): void {
    this.headOffset += bytes;
    this.queued -= bytes;
    if (this.headOffset === head.length) {
      this.chunks.shift();
      this.headOffset = 0;
    }
  }
}
