/**
 * `/ws/call-audio` (protocol.ts): the browser as microphone and earpiece of the host's Bluetooth
 * hands-free link. Registered only with CALL_AUDIO=1; nothing here loads PipeWire otherwise.
 */
import { G722Decoder, G722Encoder } from "@common/g722.ts";
import {
  CALL_AUDIO_MAX_FRAME_SAMPLES,
  CALL_AUDIO_RATE,
  type CallAudioClientMessage,
  CallAudioFrame,
  type CallAudioStatus,
} from "@common/protocol.ts";
import { LiveSockets } from "../adb/ws.ts";
import type { AppRouter, AppServices, AppSocket } from "../app.ts";
import { BYTES_PER_SAMPLE, type GraphConnector } from "./graph.ts";
import { type CallAudioMember, CallAudioSession } from "./session.ts";
import { connectWorkerGraph } from "./workerGraph.ts";

const FRAME_HEADER_BYTES = 1;
/** G.722 packs two samples into a byte. */
const G722_SAMPLES_PER_BYTE = 2;
const PCM_BYTES_PER_SECOND = CALL_AUDIO_RATE * BYTES_PER_SAMPLE;
/** A socket with more than this much far-end audio still unsent skips frames to catch up. */
const EAR_BACKLOG_SECONDS = 2;

/** What a socket's `state` holds. */
interface CallSocket {
  member: CallAudioMember;
  /** packs the far end for this socket when its join asked for G.722; a frame it skips is never packed */
  encoder: G722Encoder | undefined;
  /** unpacks its G.722 microphone frames; new with every join, as the sender's coder is */
  decoder: G722Decoder;
}

function parseClientMessage(text: string): CallAudioClientMessage | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { type, codec } = parsed as Record<string, unknown>;
  if (type === "join") return { type, codec: codec === "g722" ? "g722" : "pcm" };
  return type === "leave" || type === "take" ? { type } : undefined;
}

export function registerCallAudio(
  router: AppRouter,
  services: AppServices,
  connect: GraphConnector = connectWorkerGraph,
): void {
  if (!services.config.callAudio) return;
  const log = services.log("call-audio");
  const session = new CallAudioSession({
    connect,
    log,
    later: (task, ms) => {
      const timer = setTimeout(task, ms);
      return () => clearTimeout(timer);
    },
  });
  session.start();
  const live = new LiveSockets(services, (ws) => (ws.data.state as CallSocket | undefined)?.member.close());
  services.onShutdown?.(() => session.stop());

  router.ws("/ws/call-audio", "auth", () => undefined, {
    open(ws: AppSocket) {
      live.add(ws);
      const socket: CallSocket = {
        encoder: undefined,
        decoder: new G722Decoder(),
        member: session.attach({
          status: (state, microphone) => {
            const message: CallAudioStatus = { type: "status", ...state, microphone };
            if (ws.readyState === 1) ws.send(JSON.stringify(message));
          },
          ear: (pcm) => {
            const encoder = socket.encoder;
            const backlog = EAR_BACKLOG_SECONDS * PCM_BYTES_PER_SECOND;
            const limit = encoder ? backlog / (BYTES_PER_SAMPLE * G722_SAMPLES_PER_BYTE) : backlog;
            if (ws.readyState !== 1 || ws.getBufferedAmount() > limit) return;
            const audio = encoder
              ? encoder.encode(new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / BYTES_PER_SAMPLE))
              : pcm;
            const frame = new Uint8Array(FRAME_HEADER_BYTES + audio.length);
            frame[0] = encoder ? CallAudioFrame.G722 : CallAudioFrame.PCM;
            frame.set(audio, FRAME_HEADER_BYTES);
            ws.send(frame);
          },
        }),
      };
      ws.data.state = socket;
    },
    message(ws: AppSocket, data: string | Buffer) {
      const socket = ws.data.state as CallSocket | undefined;
      if (!socket) return;
      if (typeof data === "string") {
        const message = parseClientMessage(data);
        if (message?.type === "join") {
          socket.encoder = message.codec === "g722" ? new G722Encoder() : undefined;
          socket.decoder = new G722Decoder();
          socket.member.join();
        } else if (message?.type === "leave") socket.member.leave();
        else if (message?.type === "take") socket.member.take();
        return;
      }
      const audio = data.subarray(FRAME_HEADER_BYTES);
      if (audio.length === 0) return;
      if (data[0] === CallAudioFrame.PCM) {
        if (audio.length > CALL_AUDIO_MAX_FRAME_SAMPLES * BYTES_PER_SAMPLE || audio.length % BYTES_PER_SAMPLE) return;
        // Copy: the queue keeps the bytes after this callback returns.
        socket.member.microphone(new Uint8Array(audio));
      } else if (data[0] === CallAudioFrame.G722) {
        if (audio.length > CALL_AUDIO_MAX_FRAME_SAMPLES / G722_SAMPLES_PER_BYTE) return;
        // Unpacked whether or not the call takes it: the coder must see every frame its sender packed.
        socket.member.microphone(new Uint8Array(socket.decoder.decode(audio).buffer));
      }
    },
    close(ws: AppSocket) {
      live.delete(ws);
      (ws.data.state as CallSocket | undefined)?.member.close();
    },
  });
}
