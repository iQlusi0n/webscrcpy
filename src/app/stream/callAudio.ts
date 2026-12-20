/**
 * Call audio (protocol.ts, /ws/call-audio): this page as the microphone and earpiece of the
 * call the host's Bluetooth hands-free link carries. The socket is open for as long as the
 * stream view is, to know whether the link is this device's; the microphone is opened only
 * when the user switches call audio on.
 */
import { type CallAudioClientMessage, CallAudioFrame, type CallAudioStatus } from "@common/protocol.ts";

/** Written next to the page's bundle by scripts/build-web.ts from callAudioWorklet.ts. */
export const CALL_AUDIO_WORKLET_FILE = "callAudioWorklet.js";

const RECONNECT_MS = 5000;
const FRAME_HEADER_BYTES = 1;

export interface CallAudioView {
  /** the host can carry this device's calls, as far as it knows: show the controls */
  offered: boolean;
  /** this page is the call's microphone and earpiece */
  on: boolean;
  muted: boolean;
  /** the microphone is open and a call hears it */
  live: boolean;
  /** what the user should know right now; empty when there is nothing to say */
  note: string;
}

interface AudioPath {
  context: AudioContext;
  media: MediaStream;
  ear: AudioWorkletNode;
  /** The microphone's side of the graph. Referenced for as long as the path is: browsers have collected a source node that only the graph still held, and its audio stopped with it. */
  microphone: AudioNode[];
}

export class CallAudio {
  private ws: WebSocket | null = null;
  private status: CallAudioStatus | null = null;
  private path: AudioPath | null = null;
  /** the context of a switch-on that is still waiting, for the user's answer to the microphone prompt at the longest */
  private opening: AudioContext | null = null;
  private on = false;
  private muted = false;
  private failure = "";
  private stopped = false;
  private retry: number | undefined;
  /** bumped by every switch-on and switch-off, so a slow switch-on can tell it was overtaken */
  private generation = 0;

  constructor(
    /** the device's Bluetooth address, as CallAudioStatus.link reports it */
    private readonly address: string,
    private readonly onView: (view: CallAudioView) => void,
  ) {
    this.connect();
  }

  get view(): CallAudioView {
    const status = this.status;
    const taken = status?.microphone === "taken";
    let note = this.failure;
    // only once the microphone is open: until then the browser's own prompt is what there is to read
    const ready = this.on && this.path !== null;
    if (!note && ready && taken) note = "another browser holds the microphone; you can listen";
    else if (!note && ready && !status?.call) note = "waiting for a call on the phone";
    return {
      offered: this.offered,
      on: this.on,
      muted: this.muted,
      live: this.on && !this.muted && !taken && status?.call === true && this.path !== null,
      note,
    };
  }

  /** Not while the link is known to be another phone's; an unknown link may yet turn out to be ours. */
  private get offered(): boolean {
    const status = this.status;
    return status?.available === true && (status.link === null || status.link === this.address);
  }

  async setOn(on: boolean): Promise<void> {
    if (this.stopped || on === this.on) return;
    if (!on) {
      this.switchOff("");
      return;
    }
    this.on = true;
    this.failure = "";
    const generation = ++this.generation;
    this.publish();
    let path: AudioPath;
    try {
      path = await this.openPath();
    } catch (error) {
      if (generation === this.generation)
        this.switchOff(`microphone not available: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (generation !== this.generation) {
      closeAudioPath(path);
      return;
    }
    this.path = path;
    // unplugged, or taken away in the browser's or the system's settings: stopping it ourselves does not come here
    for (const track of path.media.getAudioTracks())
      track.onended = () => {
        if (this.path === path) this.switchOff("the microphone went away");
      };
    this.applyMute();
    this.send({ type: "join" });
    this.publish();
  }

  /** Also gives up the call's microphone on the server, which nobody else gets while this page holds it. */
  private switchOff(failure: string): void {
    this.on = false;
    this.failure = failure;
    this.generation++;
    this.send({ type: "leave" });
    this.closePath();
    this.publish();
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.applyMute();
    this.publish();
  }

  stop(): void {
    this.stopped = true;
    this.generation++;
    clearTimeout(this.retry);
    this.closePath();
    const ws = this.ws;
    this.ws = null;
    ws?.close();
  }

  private connect(): void {
    const scheme = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${scheme}//${location.host}/ws/call-audio`);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onmessage = (event: MessageEvent<string | ArrayBuffer>) => {
      if (typeof event.data === "string") {
        this.onStatus(event.data);
        return;
      }
      const bytes = new Uint8Array(event.data);
      if (bytes[0] !== CallAudioFrame.PCM || !this.path) return;
      // sliced: Int16Array needs an even offset, and the frame's audio starts at 1
      const pcm = new Int16Array(event.data.slice(FRAME_HEADER_BYTES, bytes.length - ((bytes.length - 1) % 2)));
      this.path.ear.port.postMessage(pcm, [pcm.buffer]);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.status = null;
      this.followLink();
      if (!this.stopped) this.retry = window.setTimeout(() => this.connect(), RECONNECT_MS);
    };
  }

  private onStatus(text: string): void {
    let status: CallAudioStatus;
    try {
      status = JSON.parse(text) as CallAudioStatus;
    } catch {
      return;
    }
    if (status.type !== "status") return;
    this.status = status;
    this.followLink();
  }

  /** The controls disappear when the call turns out to be another phone's, or with the server; an open microphone must not outlive them. */
  private followLink(): void {
    if (this.on && !this.offered) void this.setOn(false);
    else this.publish();
  }

  /** The context is made before the first await: some browsers start one only inside the click that asked for it. */
  private async openPath(): Promise<AudioPath> {
    if (!navigator.mediaDevices) throw new Error("this page is not a secure origin");
    const context = new AudioContext({ latencyHint: "interactive" });
    this.opening = context;
    let media: MediaStream | undefined;
    try {
      media = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
      await context.audioWorklet.addModule(`/${CALL_AUDIO_WORKLET_FILE}`);
      await context.resume();
      const microphone = new AudioWorkletNode(context, "call-microphone", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
        channelCountMode: "explicit",
      });
      microphone.port.onmessage = (event: MessageEvent<Int16Array>) => this.onMicrophoneFrame(event.data);
      const source = context.createMediaStreamSource(media);
      source.connect(microphone);
      // A node is only run while it leads to the output; this one writes nothing there.
      const sink = context.createGain();
      sink.gain.value = 0;
      microphone.connect(sink).connect(context.destination);
      const ear = new AudioWorkletNode(context, "call-ear", {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });
      ear.connect(context.destination);
      return { context, media, ear, microphone: [source, microphone, sink] };
    } catch (error) {
      closeAudioPath({ context, media });
      throw error;
    } finally {
      if (this.opening === context) this.opening = null;
    }
  }

  private onMicrophoneFrame(frame: Int16Array): void {
    const ws = this.ws;
    const status = this.status;
    if (this.muted || !this.on || status?.call !== true || ws?.readyState !== WebSocket.OPEN) return;
    // the server would drop it: the microphone is somebody else's until they leave
    if (status.microphone === "taken") return;
    const out = new Uint8Array(FRAME_HEADER_BYTES + frame.byteLength);
    out[0] = CallAudioFrame.PCM;
    out.set(new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength), FRAME_HEADER_BYTES);
    ws.send(out);
  }

  /** A disabled track is how the browser shows the microphone as muted; no frame is sent either. */
  private applyMute(): void {
    for (const track of this.path?.media.getAudioTracks() ?? []) track.enabled = !this.muted;
  }

  private closePath(): void {
    if (this.opening) closeAudioPath({ context: this.opening });
    this.opening = null;
    if (this.path) closeAudioPath(this.path);
    this.path = null;
  }

  private send(message: CallAudioClientMessage): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
  }

  private publish(): void {
    if (!this.stopped) this.onView(this.view);
  }
}

function closeAudioPath(path: { context: AudioContext; media?: MediaStream | undefined }): void {
  for (const track of path.media?.getTracks() ?? []) track.stop();
  if (path.context.state !== "closed") void path.context.close().catch(() => undefined);
}
