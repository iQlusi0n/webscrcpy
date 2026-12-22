/**
 * Call audio (protocol.ts, /ws/call-audio): this page as the microphone and earpiece of the
 * call the host's Bluetooth hands-free link carries. The socket is open for as long as the
 * stream view is, to know whether the link is this device's and whether a call is up; the
 * microphone is opened only when the user switches call audio on.
 */
import { G722Encoder } from "@common/g722.ts";
import { type CallAudioClientMessage, CallAudioFrame, type CallAudioStatus } from "@common/protocol.ts";

/** Written next to the page's bundle by scripts/build-web.ts from callAudioWorklet.ts. */
export const CALL_AUDIO_WORKLET_FILE = "callAudioWorklet.js";

const RECONNECT_MS = 5000;
const FRAME_HEADER_BYTES = 1;
/** The level meter's range: a peak this far below full scale, or lower, shows as nothing. */
const METER_RANGE_DB = 50;

const MICROPHONE_STORAGE_KEY = "webscrcpy.call.microphone";
const SPEAKER_STORAGE_KEY = "webscrcpy.call.speaker";

export interface CallAudioView {
  /** the host can carry this device's calls, as far as it knows: show the controls */
  offered: boolean;
  /** a call's audio is up on this device's link right now */
  call: boolean;
  /** this page is the call's microphone and earpiece */
  on: boolean;
  /** and its microphone is open: the browser's prompt, if any, has been answered */
  ready: boolean;
  muted: boolean;
  /** another browser is the one talking in the call; this one hears it and can take over */
  taken: boolean;
  /** the microphone is open and a call hears it */
  live: boolean;
  /** what the user should know right now; empty when there is nothing to say */
  note: string;
}

export interface CallAudioDevice {
  id: string;
  label: string;
}

/** What there is to choose from, and what is chosen; the id "" is the system's default. */
export interface CallAudioDevices {
  microphones: CallAudioDevice[];
  /** empty where the browser cannot send a page's audio to an output of its choice */
  speakers: CallAudioDevice[];
  microphone: string;
  speaker: string;
}

/** AudioContext.setSinkId: Chromium has it, TypeScript's DOM library does not describe it yet. */
interface OutputChoice {
  setSinkId?(id: string): Promise<void>;
}

interface AudioPath {
  context: AudioContext;
  media: MediaStream;
  ear: AudioWorkletNode;
  /** the node the microphone is connected to: makes the frames */
  framer: AudioWorkletNode;
  /** The microphone's source in the graph. Referenced for as long as it is in use: browsers have collected a source node that only the graph still held, and its audio stopped with it. */
  source: MediaStreamAudioSourceNode;
  /** kept for the same reason */
  sink: GainNode;
}

function stored(key: string): string {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function store(key: string, value: string): void {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    // storage is off: the choice lasts for this page
  }
}

/** A device chosen earlier is preferred, not required: one that was unplugged since must not keep the call silent. */
function microphoneConstraints(deviceId: string): MediaTrackConstraints {
  return {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    channelCount: 1,
    ...(deviceId ? { deviceId: { ideal: deviceId } } : {}),
  };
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
  /** packs the microphone; a new one with every join, as the server's decoder is */
  private encoder = new G722Encoder();
  private microphoneId = stored(MICROPHONE_STORAGE_KEY);
  private speakerId = stored(SPEAKER_STORAGE_KEY);

  constructor(
    /** the device's Bluetooth address, as CallAudioStatus.link reports it */
    private readonly address: string,
    private readonly onView: (view: CallAudioView) => void,
    /** the open microphone's level, 0 (nothing) to 1 (full scale) on a decibel scale; many times a second */
    private readonly onLevel: (level: number) => void,
  ) {
    this.connect();
  }

  get view(): CallAudioView {
    const status = this.status;
    const call = status?.call === true && status.link === this.address;
    // only once the microphone is open: until then the browser's own prompt is what there is to read
    const ready = this.on && this.path !== null;
    const taken = ready && status?.microphone === "taken";
    let note = this.failure;
    if (!note && taken) note = "another browser is talking in this call; you can listen, or take the microphone";
    else if (!note && ready && !call) note = "waiting for a call on the phone";
    else if (!note && !this.on && call) note = "a call is up: the headset button brings it to this computer";
    return {
      offered: this.offered,
      call,
      on: this.on,
      ready,
      muted: this.muted,
      taken,
      live: ready && !this.muted && !taken && call,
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
    // gone while the rest of the path was being put together: no `ended` event comes for a track that has already ended
    if (path.media.getAudioTracks().some((track) => track.readyState === "ended")) {
      closeAudioPath(path);
      this.switchOff("the microphone went away");
      return;
    }
    this.path = path;
    this.watchMicrophone(path);
    this.applyMute();
    this.encoder = new G722Encoder();
    this.send({ type: "join", codec: "g722" });
    this.publish();
  }

  /** Also gives up the call's microphone on the server, which this page holds until then. */
  private switchOff(failure: string): void {
    this.on = false;
    this.failure = failure;
    this.generation++;
    this.send({ type: "leave" });
    this.closePath();
    this.onLevel(0);
    this.publish();
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.applyMute();
    if (muted) this.onLevel(0);
    this.publish();
  }

  /** Become the one who talks: whoever held the call's microphone hears and can take it back. */
  take(): void {
    this.send({ type: "take" });
  }

  /** The microphones and speakers to choose from. Their names are known only once the microphone has been allowed. */
  async devices(): Promise<CallAudioDevices> {
    const all = navigator.mediaDevices ? await navigator.mediaDevices.enumerateDevices() : [];
    const of = (kind: MediaDeviceKind, word: string): CallAudioDevice[] =>
      all
        // the browser's own "default" entry stands for the same thing as our empty id
        .filter((device) => device.kind === kind && device.deviceId !== "" && device.deviceId !== "default")
        .map((device, index) => ({ id: device.deviceId, label: device.label || `${word} ${String(index + 1)}` }));
    return {
      microphones: of("audioinput", "Microphone"),
      speakers: "setSinkId" in AudioContext.prototype ? of("audiooutput", "Speaker") : [],
      microphone: this.microphoneId,
      speaker: this.speakerId,
    };
  }

  /** Remembered for the next call too; an open microphone is exchanged at once, without leaving the call. */
  async setMicrophone(deviceId: string): Promise<void> {
    this.microphoneId = deviceId;
    store(MICROPHONE_STORAGE_KEY, deviceId);
    const path = this.path;
    if (!path) return;
    let media: MediaStream;
    try {
      media = await navigator.mediaDevices.getUserMedia({ audio: microphoneConstraints(deviceId) });
    } catch (error) {
      // an answer that comes after call audio went off, or after another choice, is about nothing any more
      if (this.path !== path || this.microphoneId !== deviceId) return;
      this.failure = `microphone not available: ${error instanceof Error ? error.message : String(error)}`;
      this.publish();
      return;
    }
    // Overtaken: call audio went off, or another microphone was chosen meanwhile and whichever opens last must not win.
    if (this.path !== path || this.microphoneId !== deviceId) {
      for (const track of media.getTracks()) track.stop();
      return;
    }
    for (const track of path.media.getTracks()) {
      // ours to stop: not the microphone going away
      track.onended = null;
      track.stop();
    }
    path.source.disconnect();
    path.media = media;
    path.source = path.context.createMediaStreamSource(media);
    path.source.connect(path.framer);
    this.watchMicrophone(path);
    this.applyMute();
    this.failure = "";
    this.publish();
  }

  async setSpeaker(deviceId: string): Promise<void> {
    this.speakerId = deviceId;
    store(SPEAKER_STORAGE_KEY, deviceId);
    const path = this.path;
    const context: (AudioContext & OutputChoice) | undefined = path?.context;
    if (!context?.setSinkId) return;
    let failure = "";
    try {
      await context.setSinkId(deviceId);
    } catch (error) {
      failure = `speaker not available: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (this.path !== path || this.speakerId !== deviceId) return;
    this.failure = failure;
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
      const ear = this.path?.ear;
      if (!ear) return;
      const bytes = new Uint8Array(event.data);
      const kind = bytes[0];
      // Every frame goes on, in order: the worklet's G.722 decoder must see all that the server packed.
      if (kind === CallAudioFrame.G722) {
        const packed = bytes.slice(FRAME_HEADER_BYTES);
        ear.port.postMessage(packed, [packed.buffer]);
      } else if (kind === CallAudioFrame.PCM) {
        // sliced: Int16Array needs an even offset, and the frame's audio starts at 1
        const pcm = new Int16Array(event.data.slice(FRAME_HEADER_BYTES, bytes.length - ((bytes.length - 1) % 2)));
        ear.port.postMessage(pcm, [pcm.buffer]);
      }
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
    const context: AudioContext & OutputChoice = new AudioContext({ latencyHint: "interactive" });
    this.opening = context;
    let media: MediaStream | undefined;
    try {
      media = await navigator.mediaDevices.getUserMedia({ audio: microphoneConstraints(this.microphoneId) });
      // a speaker chosen earlier that is gone now: the default one plays
      if (this.speakerId && context.setSinkId) await context.setSinkId(this.speakerId).catch(() => undefined);
      await context.audioWorklet.addModule(`/${CALL_AUDIO_WORKLET_FILE}`);
      await context.resume();
      const framer = new AudioWorkletNode(context, "call-microphone", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
        channelCountMode: "explicit",
      });
      framer.port.onmessage = (event: MessageEvent<Int16Array>) => this.onMicrophoneFrame(event.data);
      const source = context.createMediaStreamSource(media);
      source.connect(framer);
      // A node is only run while it leads to the output; this one writes nothing there.
      const sink = context.createGain();
      sink.gain.value = 0;
      framer.connect(sink).connect(context.destination);
      const ear = new AudioWorkletNode(context, "call-ear", {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });
      ear.connect(context.destination);
      return { context, media, ear, framer, source, sink };
    } catch (error) {
      closeAudioPath({ context, media });
      throw error;
    } finally {
      if (this.opening === context) this.opening = null;
    }
  }

  /** Unplugged, or taken away in the browser's or the system's settings; stopping a track ourselves does not come here. */
  private watchMicrophone(path: AudioPath): void {
    const media = path.media;
    for (const track of media.getAudioTracks())
      track.onended = () => {
        if (this.path === path && path.media === media) this.switchOff("the microphone went away");
      };
  }

  private onMicrophoneFrame(frame: Int16Array): void {
    const ws = this.ws;
    const status = this.status;
    if (this.muted || !this.on) return;
    let peak = 0;
    for (let i = 0; i < frame.length; i++) peak = Math.max(peak, Math.abs(frame[i] ?? 0));
    this.onLevel(peak > 0 ? Math.max(0, 1 + (20 * Math.log10(peak / 32768)) / METER_RANGE_DB) : 0);
    if (status?.call !== true || ws?.readyState !== WebSocket.OPEN) return;
    // the server would drop it: the microphone is somebody else's until they leave or we take it
    if (status.microphone === "taken") return;
    // Packed only when sent: the server's decoder follows this encoder byte for byte.
    const packed = this.encoder.encode(frame);
    const out = new Uint8Array(FRAME_HEADER_BYTES + packed.length);
    out[0] = CallAudioFrame.G722;
    out.set(packed, FRAME_HEADER_BYTES);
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
