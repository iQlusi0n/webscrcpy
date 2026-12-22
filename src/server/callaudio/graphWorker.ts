/**
 * Worker entry: runs pipewire.ts on a thread of its own and speaks workerGraph.ts's messages.
 * Nothing else may run here; this thread's only job is to serve PipeWire on time.
 */
import type { CaptureStream, Graph, PlaybackStream } from "./graph.ts";
import { connectPipeWire } from "./pipewire.ts";
import type { GraphCommand, GraphEvent } from "./workerGraph.ts";

declare var self: Worker;

interface OpenStream {
  graph: number;
  stream: CaptureStream | PlaybackStream;
}

const graphs = new Map<number, Graph>();
const streams = new Map<number, OpenStream>();

function post(event: GraphEvent, transfer: Transferable[] = []): void {
  self.postMessage(event, transfer);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function open(graph: number): void {
  try {
    graphs.set(
      graph,
      connectPipeWire({
        ready: (version) => post({ event: "ready", graph, version }),
        added: (object) => post({ event: "added", graph, object }),
        removed: (id) => post({ event: "removed", graph, id }),
        lost: (reason) => post({ event: "lost", graph, reason }),
      }),
    );
  } catch (error) {
    post({ event: "lost", graph, reason: message(error) });
  }
}

function close(graph: number): void {
  // closing the graph closes its streams
  for (const [id, entry] of streams) if (entry.graph === graph) streams.delete(id);
  graphs.get(graph)?.close();
  graphs.delete(graph);
}

function openStream(command: Extract<GraphCommand, { op: "capture" | "playback" }>): void {
  const graph = graphs.get(command.graph);
  const id = command.stream;
  const options = {
    target: command.target,
    rate: command.rate,
    name: command.name,
    onEnd: (reason: string) => {
      streams.delete(id);
      post({ event: "end", stream: id, reason });
    },
  };
  if (!graph) {
    options.onEnd("the audio graph is closed");
    return;
  }
  try {
    const stream =
      command.op === "playback"
        ? graph.playback({ ...options, onStats: (stats) => post({ event: "stats", stream: id, stats }) })
        : graph.capture({ ...options, onPcm: (pcm) => post({ event: "pcm", stream: id, pcm }, [pcm.buffer]) });
    streams.set(id, { graph: command.graph, stream });
  } catch (error) {
    options.onEnd(message(error));
  }
}

self.onmessage = (event: MessageEvent<GraphCommand>) => {
  const command = event.data;
  if (command.op === "write") {
    const entry = streams.get(command.stream);
    if (entry && "write" in entry.stream) entry.stream.write(command.pcm);
  } else if (command.op === "closeStream") {
    streams.get(command.stream)?.stream.close();
    streams.delete(command.stream);
  } else if (command.op === "open") open(command.graph);
  else if (command.op === "close") close(command.graph);
  else openStream(command);
};
