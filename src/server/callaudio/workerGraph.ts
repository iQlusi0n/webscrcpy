/**
 * The audio graph as the server's main thread sees it: a proxy for pipewire.ts running in a
 * worker thread (graphWorker.ts). PipeWire must be served within one graph cycle, about 10 ms,
 * and the main thread cannot promise that while it relays video or moves files; measured, every
 * pause longer than a cycle was an audible gap. The worker does nothing else, so its timing
 * holds, and a late main thread only delays audio that both ends already buffer.
 */
import type {
  CaptureOptions,
  CaptureStream,
  Graph,
  GraphConnector,
  GraphListener,
  GraphObject,
  PlaybackOptions,
  PlaybackStats,
  PlaybackStream,
  StreamOptions,
} from "./graph.ts";

/** main thread → worker */
export type GraphCommand =
  | { op: "open"; graph: number }
  | { op: "close"; graph: number }
  | { op: "capture" | "playback"; graph: number; stream: number; target: string; rate: number; name: string }
  | { op: "write"; stream: number; pcm: Uint8Array }
  | { op: "closeStream"; stream: number };

/** worker → main thread */
export type GraphEvent =
  | { event: "ready"; graph: number; version: string }
  | { event: "added"; graph: number; object: GraphObject }
  | { event: "removed"; graph: number; id: number }
  | { event: "lost"; graph: number; reason: string }
  | { event: "pcm"; stream: number; pcm: Uint8Array }
  | { event: "stats"; stream: number; stats: PlaybackStats }
  | { event: "end"; stream: number; reason: string };

/**
 * Where the worker's code is. From source it is the file next to this one. `bun build --compile`
 * keeps a second entry point under its path from the directory the entry points share, which
 * for src/server/index.ts and this worker is src/server (scripts/build-binary.ts lists both).
 */
const WORKER_ENTRY =
  Bun.embeddedFiles.length > 0 ? "./callaudio/graphWorker.ts" : new URL("./graphWorker.ts", import.meta.url).href;

interface StreamEnd {
  onPcm?(pcm: Uint8Array): void;
  onStats?(stats: PlaybackStats): void;
  onEnd(reason: string): void;
}

/** The worker, its open graphs and streams. One worker serves every graph for the life of the process. */
class GraphWorker {
  private readonly worker: Worker;
  private readonly graphs = new Map<number, GraphListener>();
  private readonly streams = new Map<number, StreamEnd>();
  private nextId = 1;
  failed = false;

  constructor() {
    this.worker = new Worker(WORKER_ENTRY);
    this.worker.onmessage = (message: MessageEvent<GraphEvent>) => this.onEvent(message.data);
    // the worker's code threw: nothing in it can be trusted to answer any more
    this.worker.onerror = (error) => {
      this.failed = true;
      const listeners = [...this.graphs.values()];
      this.graphs.clear();
      this.streams.clear();
      for (const listener of listeners) listener.lost(`the audio worker failed: ${error.message}`);
    };
  }

  open(listener: GraphListener): Graph {
    const graph = this.nextId++;
    this.graphs.set(graph, listener);
    this.post({ op: "open", graph });
    const stream = (op: "capture" | "playback", options: StreamOptions, end: StreamEnd): number => {
      const id = this.nextId++;
      this.streams.set(id, end);
      this.post({ op, graph, stream: id, target: options.target, rate: options.rate, name: options.name });
      return id;
    };
    const closeStream = (id: number): void => {
      if (this.streams.delete(id)) this.post({ op: "closeStream", stream: id });
    };
    return {
      capture: (options: CaptureOptions): CaptureStream => {
        const id = stream("capture", options, { onPcm: options.onPcm, onEnd: options.onEnd });
        return { close: () => closeStream(id) };
      },
      playback: (options: PlaybackOptions): PlaybackStream => {
        const id = stream("playback", options, {
          onEnd: options.onEnd,
          ...(options.onStats ? { onStats: options.onStats } : {}),
        });
        return {
          write: (pcm) => {
            if (this.streams.has(id)) this.worker.postMessage({ op: "write", stream: id, pcm }, [pcm.buffer]);
          },
          close: () => closeStream(id),
        };
      },
      close: () => {
        if (this.graphs.delete(graph)) this.post({ op: "close", graph });
      },
    };
  }

  private post(command: GraphCommand): void {
    if (!this.failed) this.worker.postMessage(command);
  }

  private onEvent(event: GraphEvent): void {
    if (event.event === "pcm") {
      this.streams.get(event.stream)?.onPcm?.(event.pcm);
      return;
    }
    if (event.event === "stats") {
      this.streams.get(event.stream)?.onStats?.(event.stats);
      return;
    }
    if (event.event === "end") {
      const stream = this.streams.get(event.stream);
      this.streams.delete(event.stream);
      stream?.onEnd(event.reason);
      return;
    }
    const listener = this.graphs.get(event.graph);
    if (!listener) return;
    if (event.event === "ready") listener.ready(event.version);
    else if (event.event === "added") listener.added(event.object);
    else if (event.event === "removed") listener.removed(event.id);
    else listener.lost(event.reason);
  }
}

let shared: GraphWorker | undefined;

/** Connects through the worker; started on first use, replaced if its code ever failed. */
export const connectWorkerGraph: GraphConnector = (listener) => {
  if (!shared || shared.failed) shared = new GraphWorker();
  return shared.open(listener);
};
