/**
 * AudioWorklet module for call audio, bundled on its own by scripts/build-web.ts into
 * CALL_AUDIO_WORKLET_FILE (the Content-Security-Policy admits scripts from files only). Runs in
 * the audio thread's global scope: nothing from the page exists here.
 *
 *   call-microphone  microphone in → mono S16 frames of CALL_AUDIO_FRAME_SAMPLES at CALL_AUDIO_RATE, posted to the page
 *   call-ear         the far end at CALL_AUDIO_RATE posted by the page, S16 or G.722 → the speakers
 */
import { G722Decoder } from "@common/g722.ts";
import { playoutLimits } from "@common/playout.ts";
import { CALL_AUDIO_FRAME_SAMPLES, CALL_AUDIO_RATE } from "@common/protocol.ts";
import { floatToS16, PlayoutQueue, Resampler } from "./callDsp.ts";

// AudioWorkletGlobalScope, which TypeScript's DOM library does not describe
declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void;

/** With more than this waiting the audio thread has stalled, and the far end skips ahead. */
const EAR_LIMIT_SECONDS = 0.3;

class CallMicrophone extends AudioWorkletProcessor {
  private readonly resampler = new Resampler(sampleRate, CALL_AUDIO_RATE);
  private frame = new Int16Array(CALL_AUDIO_FRAME_SAMPLES);
  private filled = 0;

  process(inputs: Float32Array[][]): boolean {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    let samples = this.resampler.process(channel);
    while (samples.length > 0) {
      const take = Math.min(samples.length, CALL_AUDIO_FRAME_SAMPLES - this.filled);
      floatToS16(samples.subarray(0, take), this.frame, this.filled);
      this.filled += take;
      samples = samples.subarray(take);
      if (this.filled === CALL_AUDIO_FRAME_SAMPLES) {
        this.port.postMessage(this.frame, [this.frame.buffer]);
        this.frame = new Int16Array(CALL_AUDIO_FRAME_SAMPLES);
        this.filled = 0;
      }
    }
    return true;
  }
}

class CallEar extends AudioWorkletProcessor {
  private readonly resampler = new Resampler(CALL_AUDIO_RATE, sampleRate);
  private readonly queue = new PlayoutQueue(playoutLimits(sampleRate), Math.round(EAR_LIMIT_SECONDS * sampleRate));
  /** One decoder for the life of this node: the page makes a new node for every join. */
  private readonly decoder = new G722Decoder();

  constructor() {
    super();
    // bytes are G.722, samples are samples
    this.port.onmessage = (event: MessageEvent<Int16Array | Uint8Array>) => {
      const pcm = event.data instanceof Uint8Array ? this.decoder.decode(event.data) : event.data;
      const samples = new Float32Array(pcm.length);
      for (let i = 0; i < pcm.length; i++) samples[i] = (pcm[i] ?? 0) / 32768;
      this.queue.push(this.resampler.process(samples));
    };
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const [first, ...others] = outputs[0] ?? [];
    if (!first) return true;
    this.queue.pull(first);
    for (const channel of others) channel.set(first);
    return true;
  }
}

registerProcessor("call-microphone", CallMicrophone);
registerProcessor("call-ear", CallEar);
