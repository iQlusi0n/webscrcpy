/**
 * The host's Bluetooth hands-free link as one shared session: finds the phone's two audio nodes
 * in the graph, keeps a capture and a playback stream on them for as long as a call's audio is
 * up, and hands the audio to whoever joined. Pure logic over `Graph`; the graph itself and the
 * clock are injected.
 */
import { CALL_AUDIO_RATE } from "@common/protocol.ts";
import type { Logger } from "../app.ts";
import type { CaptureStream, Graph, GraphConnector, GraphObject, PlaybackStats, PlaybackStream } from "./graph.ts";

/** Reconnect delays after the audio daemon could not be reached or went away; the last one repeats. */
const RECONNECT_MS = [1_000, 2_000, 5_000, 10_000];
/** A stream that could not be opened, or ended while its node is still there, is tried again after this. */
const STREAM_RETRY_MS = 1_000;

const CONNECTING = "connecting to PipeWire";

const HEADSET_NODE = /^bluez_(input|output)\./;
const ADDRESS_IN_NAME = /[0-9A-F]{2}(?:_[0-9A-F]{2}){5}/i;

export interface CallAudioState {
  available: boolean;
  message?: string;
  link: string | null;
  call: boolean;
}

export type MicrophoneHolder = "free" | "yours" | "taken";

export interface CallAudioListener {
  status(state: CallAudioState, microphone: MicrophoneHolder): void;
  /** the far end of the call, mono S16LE at CALL_AUDIO_RATE; only while joined */
  ear(pcm: Uint8Array): void;
}

export interface CallAudioMember {
  join(): void;
  leave(): void;
  /** Become the one who talks, whoever is; only while joined. */
  take(): void;
  /** mono S16LE at CALL_AUDIO_RATE; ignored unless joined and holding the microphone, or nobody is */
  microphone(pcm: Uint8Array): void;
  close(): void;
}

export interface SessionDeps {
  connect: GraphConnector;
  log: Logger;
  /** Runs `task` after `ms`; the returned function cancels it. */
  later(task: () => void, ms: number): () => void;
}

type HeadsetRole = "source" | "sink" | "device";

interface HeadsetObject {
  role: HeadsetRole;
  address: string;
  /** `node.name`, the stream target; empty for a device */
  name: string;
}

interface Member {
  listener: CallAudioListener;
  joined: boolean;
}

/** One phone's two audio nodes. The ids tell a node that came back under its old name from the one that left. */
interface NodePair {
  address: string;
  source: string;
  sink: string;
  sourceId: number;
  sinkId: number;
}

/** What a graph object is to the hands-free link, if anything. */
export function classifyHeadsetObject(object: GraphObject): HeadsetObject | undefined {
  const name = object.props["node.name"] ?? "";
  if (object.kind === "device") {
    if (object.props["device.api"] !== "bluez5") return undefined;
    const address = bluetoothAddress(object.props, object.props["device.name"] ?? "");
    return address ? { role: "device", address, name: "" } : undefined;
  }
  const match = HEADSET_NODE.exec(name);
  if (!match) return undefined;
  const address = bluetoothAddress(object.props, name);
  // the source is what the phone sends us (the far end); the sink is what we send it (our microphone)
  return address ? { role: match[1] === "input" ? "source" : "sink", address, name } : undefined;
}

function bluetoothAddress(props: Record<string, string>, name: string): string | undefined {
  const fromName = ADDRESS_IN_NAME.exec(name)?.[0].replaceAll("_", ":");
  return (props["api.bluez5.address"] ?? fromName)?.toUpperCase();
}

export class CallAudioSession {
  private graph: Graph | undefined;
  private readonly objects = new Map<number, HeadsetObject>();
  private readonly members = new Set<Member>();
  private talker: Member | undefined;
  private capture: CaptureStream | undefined;
  private playback: PlaybackStream | undefined;
  /** the nodes the open streams were made for */
  private streamPair: NodePair | undefined;
  /** the microphone queue's last report in this call */
  private microphoneStats: PlaybackStats | undefined;
  private unavailable: string | undefined = CONNECTING;
  private attempt = 0;
  private cancelReconnect: (() => void) | undefined;
  private cancelStreamRetry: (() => void) | undefined;
  private stopped = false;
  private lastStatus = "";

  constructor(private readonly deps: SessionDeps) {}

  start(): void {
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.cancelReconnect?.();
    this.cancelStreamRetry?.();
    this.closeStreams();
    this.graph?.close();
    this.graph = undefined;
    this.objects.clear();
  }

  /** Adds a listener; it is told the current state at once. */
  attach(listener: CallAudioListener): CallAudioMember {
    const member: Member = { listener, joined: false };
    this.members.add(member);
    listener.status(this.state(), this.holderFor(member));
    const leave = (): void => {
      member.joined = false;
      if (this.talker !== member) return;
      this.talker = undefined;
      this.announce();
    };
    return {
      join: () => {
        member.joined = true;
      },
      leave,
      take: () => {
        if (!member.joined || this.talker === member) return;
        this.talker = member;
        this.announce();
      },
      microphone: (pcm) => {
        if (!member.joined) return;
        if (!this.talker) {
          this.talker = member;
          this.announce();
        }
        if (this.talker === member) this.playback?.write(pcm);
      },
      close: () => {
        leave();
        this.members.delete(member);
      },
    };
  }

  private state(): CallAudioState {
    if (this.unavailable !== undefined) return { available: false, message: this.unavailable, link: null, call: false };
    return { available: true, link: this.linkAddress() ?? null, call: this.capture !== undefined };
  }

  /** The phone whose call the streams carry, else one with a node, else the first one the graph lists as a device. */
  private linkAddress(): string | undefined {
    const pair = this.nodePair();
    if (pair) return pair.address;
    let first: string | undefined;
    for (const object of this.objects.values()) {
      if (object.role !== "device") return object.address;
      first ??= object.address;
    }
    return first;
  }

  private holderFor(member: Member): MicrophoneHolder {
    if (!this.talker) return "free";
    return this.talker === member ? "yours" : "taken";
  }

  private announce(): void {
    const state = this.state();
    const summary = JSON.stringify(state);
    if (summary !== this.lastStatus) {
      this.lastStatus = summary;
      this.deps.log.info(
        state.available
          ? `link ${state.link ?? "down"}, call audio ${state.call ? "up" : "down"}`
          : `unavailable: ${state.message ?? ""}`,
      );
    }
    for (const member of this.members) member.listener.status(state, this.holderFor(member));
  }

  private connect(): void {
    if (this.stopped) return;
    this.cancelReconnect = undefined;
    try {
      this.graph = this.deps.connect({
        ready: (version) => {
          this.unavailable = undefined;
          this.attempt = 0;
          this.deps.log.info(`connected to PipeWire ${version}`);
          this.announce();
        },
        added: (object) => this.onAdded(object),
        removed: (id) => this.onRemoved(id),
        lost: (reason) => this.onLost(reason),
      });
    } catch (error) {
      this.retryConnect(error instanceof Error ? error.message : String(error));
    }
  }

  private retryConnect(reason: string): void {
    this.cancelStreamRetry?.();
    this.unavailable = reason;
    const delay = RECONNECT_MS[Math.min(this.attempt, RECONNECT_MS.length - 1)] ?? 0;
    this.attempt += 1;
    this.announce();
    this.cancelReconnect = this.deps.later(() => this.connect(), delay);
  }

  private onLost(reason: string): void {
    if (this.stopped || !this.graph) return;
    this.closeStreams();
    this.graph.close();
    this.graph = undefined;
    this.objects.clear();
    this.retryConnect(reason);
  }

  private onAdded(object: GraphObject): void {
    const headset = classifyHeadsetObject(object);
    if (!headset) return;
    this.objects.set(object.id, headset);
    this.evaluate();
  }

  private onRemoved(id: number): void {
    if (!this.objects.delete(id)) return;
    this.evaluate();
  }

  /**
   * Opens the streams when a phone's source and sink are both there, closes them when either is
   * gone, and moves them when the pair is no longer the one they were opened for: a stream stays
   * on the node it was linked to, and not every stream left on a dead node reports its end.
   */
  private evaluate(): void {
    const pair = this.nodePair();
    const open = this.streamPair;
    if (open && (pair?.sourceId !== open.sourceId || pair.sinkId !== open.sinkId)) this.closeStreams();
    if (pair && !this.capture) this.openStreams(pair);
    this.announce();
  }

  /** The first phone, in the order the graph announced them, whose source and sink are both there. */
  private nodePair(): NodePair | undefined {
    for (const [sourceId, source] of this.objects) {
      if (source.role !== "source") continue;
      for (const [sinkId, sink] of this.objects)
        if (sink.role === "sink" && sink.address === source.address)
          return { address: source.address, source: source.name, sink: sink.name, sourceId, sinkId };
    }
    return undefined;
  }

  private openStreams(pair: NodePair): void {
    const graph = this.graph;
    if (!graph) return;
    this.streamPair = pair;
    const onEnd = (reason: string): void => {
      // a stream of a graph we have already given up on
      if (this.graph !== graph) return;
      // also how a call ending can look from here: the stream may notice before the registry says the node is gone
      this.deps.log.info(`call audio stream ended: ${reason}`);
      this.closeStreams();
      this.announce();
      this.retryStreams();
    };
    try {
      this.capture = graph.capture({
        target: pair.source,
        rate: CALL_AUDIO_RATE,
        name: "webscrcpy-call-ear",
        onEnd,
        onPcm: (pcm) => {
          for (const member of this.members) if (member.joined) member.listener.ear(pcm);
        },
      });
      this.playback = graph.playback({
        target: pair.sink,
        rate: CALL_AUDIO_RATE,
        name: "webscrcpy-call-microphone",
        onEnd,
        onStats: (stats) => {
          this.microphoneStats = stats;
        },
      });
    } catch (error) {
      this.deps.log.warn(`could not open the call audio: ${error instanceof Error ? error.message : String(error)}`);
      this.closeStreams();
      this.retryStreams();
    }
  }

  /** The nodes may still be there after a stream failed; nothing else would make us look again. */
  private retryStreams(): void {
    this.cancelStreamRetry?.();
    this.cancelStreamRetry = this.deps.later(() => {
      this.cancelStreamRetry = undefined;
      if (!this.stopped && this.graph) this.evaluate();
    }, STREAM_RETRY_MS);
  }

  private closeStreams(): void {
    const stats = this.microphoneStats;
    // how the call's microphone fared, for whoever reads the log after "it sounded choppy"
    if (stats && (stats.underruns > 0 || stats.droppedMs > 0))
      this.deps.log.info(
        `microphone queue: ran dry ${String(stats.underruns)} times, dropped ${String(stats.droppedMs)} ms, kept ${String(stats.cushionMs)} ms waiting`,
      );
    this.microphoneStats = undefined;
    this.capture?.close();
    this.playback?.close();
    this.capture = undefined;
    this.playback = undefined;
    this.streamPair = undefined;
  }
}
