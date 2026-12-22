/**
 * The host's PipeWire graph through libpipewire, called with bun:ffi. The only file allowed to
 * import bun:ffi (DESIGN_DECISIONS D3): a wrong offset here is a segfault of the whole server,
 * so every layout below is pinned to PipeWire 1.4 on a 64-bit little-endian host and checked
 * against C in docs/plans/call-audio.md's milestone 1.
 *
 * Threading: PipeWire's loop is pumped from the JavaScript thread this module is loaded in, and
 * the streams are opened without RT_PROCESS, so PipeWire runs them on that loop and every
 * callback below happens inside `pump()` on that thread. A pump that comes more than one graph
 * cycle late (about 10 ms) costs that cycle's audio. So while a stream is open the pump BLOCKS
 * its thread inside PipeWire until the next cycle, which is as punctual as a thread can be and
 * makes this module unfit for a thread that has anything else to do: the server loads it in a
 * worker (graphWorker.ts). Measured on the main thread and on a timer, every pause of that
 * thread and every late timer was an audible gap.
 * Nothing may destroy a PipeWire object from inside a callback; `defer()` runs it after the pump.
 */
import { CString, dlopen, JSCallback, type Library, type Pointer, ptr, read, toArrayBuffer } from "bun:ffi";
import { playoutLimits } from "@common/playout.ts";
import {
  BYTES_PER_SAMPLE,
  type CaptureOptions,
  type CaptureStream,
  type Graph,
  type GraphListener,
  type GraphObject,
  monoS16FormatPod,
  PcmQueue,
  type PlaybackOptions,
  type PlaybackStream,
  type StreamOptions,
} from "./graph.ts";

const LIBRARY = "libpipewire-0.3.so.0";
const MIN_VERSION: readonly [number, number] = [1, 4];

/**
 * While a stream is open a pump waits this long inside PipeWire for something to do. The graph
 * gives it something every cycle; the limit is for this thread's own messages (microphone
 * audio to play, commands), which are only read between pumps.
 */
const PUMP_WAIT_MS = 10;
/** With no stream open only registry events arrive (a node appearing); those are polled for. */
const PUMP_IDLE_MS = 100;
const PUMP_MAX_ROUNDS = 8;

/** What a playback stream asks for when PipeWire does not say how much it wants. */
const DEFAULT_QUANTUM_MS = 20;
/** With more than this queued the reader has stalled, and the queue falls back to its cushion (see PcmQueue). */
const PLAYBACK_QUEUE_MS = 240;
const PLAYBACK_STATS_EVERY_MS = 5_000;

// pipewire/stream.h, pipewire/core.h, pipewire/port.h
const PW_VERSION_STREAM_EVENTS = 2;
const PW_VERSION_REGISTRY_EVENTS = 0;
const PW_VERSION_CORE_EVENTS = 1;
const PW_VERSION_REGISTRY = 3;
const PW_DIRECTION_INPUT = 0;
const PW_DIRECTION_OUTPUT = 1;
const PW_ID_ANY = 0xffffffff;
const PW_ID_CORE = 0;
/** -EPIPE on the core: the daemon closed the connection. Every other core error is about one request. */
const CONNECTION_CLOSED = -32;
const PW_STREAM_FLAG_AUTOCONNECT = 1;
const PW_STREAM_FLAG_MAP_BUFFERS = 4;
const PW_STREAM_FLAG_DONT_RECONNECT = 128;
const PW_STREAM_STATE_ERROR = -1;
const PW_STREAM_STATE_UNCONNECTED = 0;
const PW_STREAM_STATE_STREAMING = 3;
const INTERFACE_KIND: Record<string, GraphObject["kind"]> = {
  "PipeWire:Interface:Node": "node",
  "PipeWire:Interface:Device": "device",
};

// struct sizes and field offsets (LP64)
const SPA_HOOK_BYTES = 48;
const STREAM_EVENTS = { bytes: 96, stateChanged: 16, process: 64 } as const;
const REGISTRY_EVENTS = { bytes: 24, global: 8, globalRemove: 16 } as const;
const CORE_EVENTS = { bytes: 80, error: 32 } as const;
const PW_BUFFER = { buffer: 0, requested: 24 } as const;
const SPA_BUFFER = { nDatas: 4, datas: 16 } as const;
const SPA_DATA = { maxsize: 20, data: 24, chunk: 32 } as const;
const SPA_CHUNK = { bytes: 16, offset: 0, size: 4, stride: 8 } as const;
const SPA_DICT = { nItems: 4, items: 8 } as const;
const SPA_DICT_ITEM = { bytes: 16, key: 0, value: 8 } as const;

const SYMBOLS = {
  pw_init: { args: ["ptr", "ptr"], returns: "void" },
  pw_get_library_version: { args: [], returns: "cstring" },
  pw_loop_new: { args: ["ptr"], returns: "ptr" },
  pw_loop_destroy: { args: ["ptr"], returns: "void" },
  pw_loop_enter: { args: ["ptr"], returns: "void" },
  pw_loop_leave: { args: ["ptr"], returns: "void" },
  pw_loop_iterate: { args: ["ptr", "i32"], returns: "i32" },
  pw_context_new: { args: ["ptr", "ptr", "u64"], returns: "ptr" },
  pw_context_destroy: { args: ["ptr"], returns: "void" },
  pw_context_connect: { args: ["ptr", "ptr", "u64"], returns: "ptr" },
  pw_core_disconnect: { args: ["ptr"], returns: "i32" },
  pw_core_add_listener: { args: ["ptr", "ptr", "ptr", "ptr"], returns: "i32" },
  pw_core_get_registry: { args: ["ptr", "u32", "u64"], returns: "ptr" },
  pw_registry_add_listener: { args: ["ptr", "ptr", "ptr", "ptr"], returns: "i32" },
  pw_proxy_destroy: { args: ["ptr"], returns: "void" },
  pw_properties_new_dict: { args: ["ptr"], returns: "ptr" },
  pw_stream_new: { args: ["ptr", "ptr", "ptr"], returns: "ptr" },
  pw_stream_add_listener: { args: ["ptr", "ptr", "ptr", "ptr"], returns: "void" },
  pw_stream_connect: { args: ["ptr", "i32", "u32", "i32", "ptr", "u32"], returns: "i32" },
  pw_stream_destroy: { args: ["ptr"], returns: "void" },
  pw_stream_dequeue_buffer: { args: ["ptr"], returns: "ptr" },
  pw_stream_queue_buffer: { args: ["ptr", "ptr"], returns: "i32" },
} as const;

type PipeWireLibrary = Library<typeof SYMBOLS>["symbols"];
/** an object the library handed out, to be handed back to it */
type Handle = Pointer | bigint;
/** any address: a handle, or one read out of a struct (those come as plain numbers) */
type Address = Handle | number;

let library: PipeWireLibrary | undefined;
/** Why the library that was loaded is of no use. It stays loaded, and every further dlopen would leave its compiled bindings behind. */
let unusable: string | undefined;

/**
 * Memory a native call reads through a pointer stored in another block. Nothing in JavaScript
 * refers to it once its address has been written down, so it is parked here until the call returns.
 */
const lent: unknown[] = [];

/** Opens the library once per process; a later failure to connect does not reopen it. */
function loadLibrary(): PipeWireLibrary {
  if (unusable !== undefined) throw new Error(unusable);
  if (library) return library;
  let lib: PipeWireLibrary;
  try {
    lib = dlopen(LIBRARY, SYMBOLS).symbols;
  } catch (error) {
    throw new Error(`${LIBRARY} could not be loaded (${error instanceof Error ? error.message : String(error)})`);
  }
  const version = String(lib.pw_get_library_version());
  const [major = 0, minor = 0] = version.split(".").map(Number);
  if (major < MIN_VERSION[0] || (major === MIN_VERSION[0] && minor < MIN_VERSION[1])) {
    unusable = `PipeWire ${version} is too old; ${MIN_VERSION.join(".")} or newer is needed`;
    throw new Error(unusable);
  }
  lib.pw_init(null, null);
  library = lib;
  return lib;
}

/** A zeroed block at an address that stays put for as long as the returned view is referenced. */
function struct(bytes: number): DataView<ArrayBuffer> {
  // A view over an ArrayBuffer made first: a bare typed array may be moved when its buffer is first asked for.
  return new DataView(new ArrayBuffer(bytes));
}

function setPointer(view: DataView, offset: number, value: Address | null): void {
  view.setBigUint64(offset, BigInt(value ?? 0), true);
}

function cString(text: string): Uint8Array<ArrayBuffer> {
  const encoded = new TextEncoder().encode(text);
  const out = new Uint8Array(new ArrayBuffer(encoded.length + 1));
  out.set(encoded);
  return out;
}

function readDict(dict: Address | null): Record<string, string> {
  const props: Record<string, string> = {};
  if (dict === null) return props;
  const count = read.u32(dict, SPA_DICT.nItems);
  const items = read.ptr(dict, SPA_DICT.items);
  for (let i = 0; i < count; i++) {
    const key = read.ptr(items, i * SPA_DICT_ITEM.bytes + SPA_DICT_ITEM.key);
    const value = read.ptr(items, i * SPA_DICT_ITEM.bytes + SPA_DICT_ITEM.value);
    if (key && value) props[new CString(key).toString()] = new CString(value).toString();
  }
  return props;
}

/** `pw_properties` from a record; the caller hands ownership to PipeWire. */
function properties(lib: PipeWireLibrary, entries: Record<string, string>): Handle | null {
  const pairs = Object.entries(entries);
  const strings = pairs.map(([key, value]) => [cString(key), cString(value)] as const);
  const items = struct(pairs.length * SPA_DICT_ITEM.bytes);
  strings.forEach(([key, value], i) => {
    setPointer(items, i * SPA_DICT_ITEM.bytes + SPA_DICT_ITEM.key, ptr(key));
    setPointer(items, i * SPA_DICT_ITEM.bytes + SPA_DICT_ITEM.value, ptr(value));
  });
  const dict = struct(16);
  dict.setUint32(SPA_DICT.nItems, pairs.length, true);
  setPointer(dict, SPA_DICT.items, ptr(items));
  lent.push(strings, items);
  const handle = lib.pw_properties_new_dict(ptr(dict));
  lent.length = 0;
  return handle;
}

interface OpenStream {
  /** the node the stream is linked to is running, so `process` is being called */
  streaming: boolean;
  destroy(): void;
  /**
   * The listener hook and event table PipeWire points at for as long as the stream exists, and
   * the format it read while connecting. Held here, not in a closure: a variable a closure never
   * reads is not kept alive for it, and the collector reusing this memory makes PipeWire jump
   * through whatever lands there.
   */
  readonly pinned: readonly ArrayBufferView[];
}

class PipeWireGraph implements Graph {
  private readonly lib: PipeWireLibrary;
  private readonly loop: Handle;
  private readonly context: Handle;
  private readonly core: Handle;
  private readonly registry: Handle;
  private readonly callbacks: JSCallback[] = [];
  /** structs PipeWire keeps pointers to; referenced here so they are not collected */
  private readonly pinned: DataView[] = [];
  private readonly streams = new Set<OpenStream>();
  private readonly deferred: Array<() => void> = [];
  private timer: Timer | undefined;
  private pumping = false;
  private closed = false;

  constructor(private readonly listener: GraphListener) {
    const lib = loadLibrary();
    this.lib = lib;
    const loop = lib.pw_loop_new(null);
    if (loop === null) throw new Error("PipeWire could not create a loop");
    const context = lib.pw_context_new(loop, null, 0);
    if (context === null) {
      lib.pw_loop_destroy(loop);
      throw new Error("PipeWire could not create a context");
    }
    const core = lib.pw_context_connect(context, null, 0);
    if (core === null) {
      lib.pw_context_destroy(context);
      lib.pw_loop_destroy(loop);
      throw new Error("the PipeWire daemon is not reachable (is it running for this user?)");
    }
    this.loop = loop;
    this.context = context;
    this.core = core;
    lib.pw_loop_enter(loop);

    const coreEvents = this.pin(struct(CORE_EVENTS.bytes));
    coreEvents.setUint32(0, PW_VERSION_CORE_EVENTS, true);
    setPointer(
      coreEvents,
      CORE_EVENTS.error,
      this.callback(["ptr", "u32", "i32", "i32", "ptr"], (_data, id, _seq, res, message) => {
        // Anything else is the daemon refusing one request (it says so when a message crosses the
        // removal of the object it was for) or belongs to one proxy; a stream reports its own
        // failure through state_changed.
        if (id !== PW_ID_CORE || res !== CONNECTION_CLOSED) return;
        const text = message ? new CString(message as Address).toString() : "the daemon closed the connection";
        this.defer(() => this.listener.lost(`lost the connection to PipeWire (${text})`));
      }),
    );
    lib.pw_core_add_listener(core, ptr(this.pin(struct(SPA_HOOK_BYTES))), ptr(coreEvents), null);

    const registry = lib.pw_core_get_registry(core, PW_VERSION_REGISTRY, 0);
    if (registry === null) {
      this.close();
      throw new Error("PipeWire did not hand out its registry");
    }
    this.registry = registry;
    const registryEvents = this.pin(struct(REGISTRY_EVENTS.bytes));
    registryEvents.setUint32(0, PW_VERSION_REGISTRY_EVENTS, true);
    setPointer(
      registryEvents,
      REGISTRY_EVENTS.global,
      this.callback(["ptr", "u32", "u32", "ptr", "u32", "ptr"], (_data, id, _permissions, type, _version, props) => {
        const kind = type ? INTERFACE_KIND[new CString(type as Address).toString()] : undefined;
        if (kind) this.listener.added({ id: Number(id), kind, props: readDict(props as Address | null) });
      }),
    );
    setPointer(
      registryEvents,
      REGISTRY_EVENTS.globalRemove,
      this.callback(["ptr", "u32"], (_data, id) => this.listener.removed(Number(id))),
    );
    lib.pw_registry_add_listener(registry, ptr(this.pin(struct(SPA_HOOK_BYTES))), ptr(registryEvents), null);
    this.schedule();
    listener.ready(String(lib.pw_get_library_version()));
  }

  capture(options: CaptureOptions): CaptureStream {
    const lib = this.lib;
    const stream = this.openStream(options, PW_DIRECTION_INPUT, (handle) => {
      for (;;) {
        const buffer = lib.pw_stream_dequeue_buffer(handle);
        if (buffer === null) return;
        const data = firstData(buffer);
        if (data) {
          const chunk = read.ptr(data.spaData, SPA_DATA.chunk);
          const offset = Math.min(read.u32(chunk, SPA_CHUNK.offset), data.maxsize);
          const size = Math.min(read.u32(chunk, SPA_CHUNK.size), data.maxsize - offset);
          // the buffer goes back to PipeWire below: copy out of it
          if (size > 0) options.onPcm(new Uint8Array(toArrayBuffer(data.memory, offset, size)).slice());
        }
        lib.pw_stream_queue_buffer(handle, buffer);
      }
    });
    return { close: () => this.closeStream(stream) };
  }

  playback(options: PlaybackOptions): PlaybackStream {
    const lib = this.lib;
    const bytesPerMs = (options.rate * BYTES_PER_SAMPLE) / 1000;
    const queue = new PcmQueue(PLAYBACK_QUEUE_MS * bytesPerMs, playoutLimits(options.rate * BYTES_PER_SAMPLE));
    let statsAt = performance.now();
    let reportedUnderruns = 0;
    const stream = this.openStream(options, PW_DIRECTION_OUTPUT, (handle) => {
      const buffer = lib.pw_stream_dequeue_buffer(handle);
      if (buffer === null) return;
      const data = firstData(buffer);
      if (data) {
        const requested = Number(read.u64(buffer, PW_BUFFER.requested)) * BYTES_PER_SAMPLE;
        const wanted = requested > 0 ? requested : DEFAULT_QUANTUM_MS * bytesPerMs;
        const size = Math.min(wanted, data.maxsize - (data.maxsize % BYTES_PER_SAMPLE));
        queue.pull(new Uint8Array(toArrayBuffer(data.memory, 0, size)));
        const chunk = new DataView(toArrayBuffer(read.ptr(data.spaData, SPA_DATA.chunk), 0, SPA_CHUNK.bytes));
        chunk.setUint32(SPA_CHUNK.offset, 0, true);
        chunk.setUint32(SPA_CHUNK.size, size, true);
        chunk.setInt32(SPA_CHUNK.stride, BYTES_PER_SAMPLE, true);
      }
      lib.pw_stream_queue_buffer(handle, buffer);
      // A dry run is reported at once: a call that ends before the next round would take it along unlogged.
      const now = performance.now();
      if (queue.underruns === reportedUnderruns && now - statsAt < PLAYBACK_STATS_EVERY_MS) return;
      statsAt = now;
      reportedUnderruns = queue.underruns;
      options.onStats?.({
        underruns: queue.underruns,
        droppedMs: Math.round(queue.dropped / bytesPerMs),
        cushionMs: Math.round(queue.cushion / bytesPerMs),
      });
    });
    return {
      // Not before the sink takes audio: what waited while the link came up would be heard late for the rest of the call.
      write: (pcm) => {
        if (stream.streaming) queue.push(pcm);
      },
      close: () => this.closeStream(stream),
    };
  }

  close(): void {
    if (this.closed) return;
    if (this.pumping) {
      this.deferred.push(() => this.close());
      return;
    }
    this.closed = true;
    clearTimeout(this.timer);
    for (const stream of this.streams) stream.destroy();
    this.streams.clear();
    const lib = this.lib;
    if (this.registry) lib.pw_proxy_destroy(this.registry);
    lib.pw_core_disconnect(this.core);
    lib.pw_context_destroy(this.context);
    lib.pw_loop_leave(this.loop);
    lib.pw_loop_destroy(this.loop);
    for (const callback of this.callbacks) callback.close();
    this.callbacks.length = 0;
    this.pinned.length = 0;
  }

  private openStream(options: StreamOptions, direction: number, process: (handle: Handle) => void): OpenStream {
    if (this.closed) throw new Error("the audio graph is closed");
    const lib = this.lib;
    const capture = direction === PW_DIRECTION_INPUT;
    const props = properties(lib, {
      "media.type": "Audio",
      "media.category": capture ? "Capture" : "Playback",
      "media.role": "Communication",
      "node.name": options.name,
      "target.object": options.target,
      "node.dont-fallback": "true",
      "node.latency": `${String((DEFAULT_QUANTUM_MS * options.rate) / 1000)}/${String(options.rate)}`,
    });
    const handle = lib.pw_stream_new(this.core, ptr(cString(options.name)), props);
    if (handle === null) throw new Error(`PipeWire could not create the stream "${options.name}"`);

    // The stream's own: closed with it, where the graph's would pile up over every call until the connection closes.
    const callbacks: JSCallback[] = [];
    const events = struct(STREAM_EVENTS.bytes);
    const hook = struct(SPA_HOOK_BYTES);
    const pod = monoS16FormatPod(options.rate);
    const params = struct(8);
    let ended = false;
    let wasStreaming = false;
    const stream: OpenStream = {
      streaming: false,
      destroy: () => {
        ended = true;
        lib.pw_stream_destroy(handle);
        for (const callback of callbacks) callback.close();
      },
      pinned: [events, hook, pod, params],
    };
    const end = (reason: string): void => {
      if (ended) return;
      ended = true;
      this.defer(() => {
        // closed by its owner in the meantime: that is not an end to report
        if (!this.streams.has(stream)) return;
        this.closeStream(stream);
        options.onEnd(reason);
      });
    };
    events.setUint32(0, PW_VERSION_STREAM_EVENTS, true);
    const onState = this.callback(
      ["ptr", "i32", "i32", "ptr"],
      (_data, _old, state, error) => {
        stream.streaming = state === PW_STREAM_STATE_STREAMING;
        if (state === PW_STREAM_STATE_STREAMING) wasStreaming = true;
        else if (state === PW_STREAM_STATE_ERROR)
          end(error ? new CString(error as Address).toString() : "the audio stream failed");
        else if (state === PW_STREAM_STATE_UNCONNECTED && wasStreaming) end(`"${options.target}" went away`);
      },
      callbacks,
    );
    const onProcess = this.callback(
      ["ptr"],
      () => {
        if (!ended) process(handle);
      },
      callbacks,
    );
    setPointer(events, STREAM_EVENTS.stateChanged, onState);
    setPointer(events, STREAM_EVENTS.process, onProcess);
    lib.pw_stream_add_listener(handle, ptr(hook), ptr(events), null);
    this.streams.add(stream);

    setPointer(params, 0, ptr(pod));
    const result = lib.pw_stream_connect(
      handle,
      direction,
      PW_ID_ANY,
      PW_STREAM_FLAG_AUTOCONNECT | PW_STREAM_FLAG_MAP_BUFFERS | PW_STREAM_FLAG_DONT_RECONNECT,
      ptr(params),
      1,
    );
    if (result < 0) {
      this.closeStream(stream);
      throw new Error(`PipeWire refused the stream "${options.name}" (error ${String(result)})`);
    }
    this.schedule();
    return stream;
  }

  private closeStream(stream: OpenStream): void {
    if (!this.streams.has(stream)) return;
    if (this.pumping) {
      this.deferred.push(() => this.closeStream(stream));
      return;
    }
    this.streams.delete(stream);
    stream.destroy();
  }

  private pin(view: DataView<ArrayBuffer>): DataView<ArrayBuffer> {
    this.pinned.push(view);
    return view;
  }

  /** A C function pointer for `handler`; it lives until its `owner` closes it. Nothing it throws may reach C. */
  private callback(
    args: Array<"ptr" | "u32" | "i32">,
    handler: (...values: unknown[]) => void,
    owner: JSCallback[] = this.callbacks,
  ): Handle | null {
    const callback = new JSCallback(
      (...values: unknown[]) => {
        try {
          handler(...values);
        } catch (error) {
          this.defer(() =>
            this.listener.lost(`callback failed: ${error instanceof Error ? error.message : String(error)}`),
          );
        }
      },
      { args, returns: "void" },
    );
    owner.push(callback);
    return callback.ptr;
  }

  private defer(task: () => void): void {
    if (this.pumping) this.deferred.push(task);
    else task();
  }

  private schedule(): void {
    clearTimeout(this.timer);
    if (this.closed) return;
    // with a stream open: at once, but through the event loop, so this thread's messages are read first
    this.timer = setTimeout(() => this.pump(), this.streams.size > 0 ? 0 : PUMP_IDLE_MS);
  }

  private pump(): void {
    if (this.closed) return;
    this.pumping = true;
    try {
      const wait = this.streams.size > 0 ? PUMP_WAIT_MS : 0;
      for (let round = 0; round < PUMP_MAX_ROUNDS; round++) {
        if (this.lib.pw_loop_iterate(this.loop, round === 0 ? wait : 0) <= 0) break;
      }
    } finally {
      this.pumping = false;
    }
    for (const task of this.deferred.splice(0)) task();
    this.schedule();
  }
}

/** The first data block of a `pw_buffer`, when it is mapped. */
function firstData(buffer: Handle): { spaData: number; memory: number; maxsize: number } | undefined {
  const spaBuffer = read.ptr(buffer, PW_BUFFER.buffer);
  if (!spaBuffer || read.u32(spaBuffer, SPA_BUFFER.nDatas) === 0) return undefined;
  const spaData = read.ptr(spaBuffer, SPA_BUFFER.datas);
  const memory = read.ptr(spaData, SPA_DATA.data);
  if (!memory) return undefined;
  return { spaData, memory, maxsize: read.u32(spaData, SPA_DATA.maxsize) };
}

/** Connects on the calling thread and throws when the daemon cannot be reached. */
export function connectPipeWire(listener: GraphListener): Graph {
  return new PipeWireGraph(listener);
}
