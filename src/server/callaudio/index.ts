/**
 * `/ws/call-audio` (protocol.ts): the browser as microphone and earpiece of the host's Bluetooth
 * hands-free link. Registered only with CALL_AUDIO=1; nothing here loads PipeWire otherwise.
 */
import {
  CALL_AUDIO_MAX_FRAME_SAMPLES,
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
const MAX_FRAME_BYTES = FRAME_HEADER_BYTES + CALL_AUDIO_MAX_FRAME_SAMPLES * BYTES_PER_SAMPLE;
/** About two seconds of far-end audio; a socket further behind than this skips frames to catch up. */
const EAR_BACKLOG_LIMIT_BYTES = 64 * 1024;

function parseClientMessage(text: string): CallAudioClientMessage | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { type } = parsed as Record<string, unknown>;
  return type === "join" || type === "leave" ? { type } : undefined;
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
  const live = new LiveSockets(services, (ws) => (ws.data.state as CallAudioMember | undefined)?.close());
  services.onShutdown?.(() => session.stop());

  router.ws("/ws/call-audio", "auth", () => undefined, {
    open(ws: AppSocket) {
      live.add(ws);
      ws.data.state = session.attach({
        status: (state, microphone) => {
          const message: CallAudioStatus = { type: "status", ...state, microphone };
          if (ws.readyState === 1) ws.send(JSON.stringify(message));
        },
        ear: (pcm) => {
          if (ws.readyState !== 1 || ws.getBufferedAmount() > EAR_BACKLOG_LIMIT_BYTES) return;
          const frame = new Uint8Array(FRAME_HEADER_BYTES + pcm.length);
          frame[0] = CallAudioFrame.PCM;
          frame.set(pcm, FRAME_HEADER_BYTES);
          ws.send(frame);
        },
      });
    },
    message(ws: AppSocket, data: string | Buffer) {
      const member = ws.data.state as CallAudioMember | undefined;
      if (!member) return;
      if (typeof data === "string") {
        const message = parseClientMessage(data);
        if (message?.type === "join") member.join();
        else if (message?.type === "leave") member.leave();
        return;
      }
      const samples = data.length - FRAME_HEADER_BYTES;
      if (data[0] !== CallAudioFrame.PCM || samples <= 0 || data.length > MAX_FRAME_BYTES) return;
      if (samples % BYTES_PER_SAMPLE !== 0) return;
      // Copy: the queue keeps the bytes after this callback returns.
      member.microphone(new Uint8Array(data.subarray(FRAME_HEADER_BYTES)));
    },
    close(ws: AppSocket) {
      live.delete(ws);
      (ws.data.state as CallAudioMember | undefined)?.close();
    },
  });
}
