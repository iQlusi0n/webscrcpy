/**
 * `/ws/shell?serial=…` — device-side PTY over `shell,v2,pty:` (D10). Binary frames are raw
 * terminal bytes in both directions; text frames carry ShellClientMessage / ShellServerMessage.
 */

import { type ShellClientMessage, type ShellServerMessage, WsClose } from "@common/protocol.ts";
import { isSerial, parseIntInRange } from "@common/validate.ts";
import { type AdbNoneProtocolPtyProcess, AdbShellProtocolPtyProcess } from "@yume-chan/adb";
import type { WritableStreamDefaultWriter } from "@yume-chan/stream-extra";
import {
  type AppRouter,
  type AppServices,
  type AppSocket,
  HttpError,
  type Logger,
  type RequestContext,
} from "../app.ts";
import { type AdbService, describe, describeForUser } from "./service.ts";
import { closeWith, LiveSockets } from "./ws.ts";

const TERMINAL_TYPE = "xterm-256color";
/** Keystrokes typed (or pasted) before the device PTY exists are held up to this many bytes. */
const EARLY_INPUT_LIMIT_BYTES = 64 * 1024;

interface ShellState {
  serial: string;
  /** set synchronously on the first `start` so a second one can't open another PTY */
  starting: boolean;
  pty?: AdbShellProtocolPtyProcess | AdbNoneProtocolPtyProcess;
  input?: WritableStreamDefaultWriter<Uint8Array>;
  earlyInput: Uint8Array[];
  earlyInputBytes: number;
  closed: boolean;
}

function parseClientMessage(text: string): ShellClientMessage | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { type, cols, rows } = parsed as Record<string, unknown>;
  const c = parseIntInRange(cols, 1, 1000);
  const r = parseIntInRange(rows, 1, 1000);
  if ((type !== "start" && type !== "resize") || c === undefined || r === undefined) return undefined;
  return { type, cols: c, rows: r };
}

async function startPty(
  ws: AppSocket,
  state: ShellState,
  service: AdbService,
  cols: number,
  rows: number,
  log: Logger,
): Promise<void> {
  const adb = await service.getAdb(state.serial);
  if (state.closed) return;
  const shellProtocol = adb.subprocess.shellProtocol;
  if (shellProtocol) {
    const pty = await shellProtocol.pty({ terminalType: TERMINAL_TYPE });
    state.pty = pty;
    // Tango rejects `exited` when the socket ends without an exit packet (every kill does that);
    // nobody awaits it on the close path, and an unobserved rejection takes the process down.
    pty.exited.catch(() => undefined);
    await pty.resize(rows, cols);
  } else {
    log.warn(`${state.serial}: device lacks shell_v2; falling back to legacy pty (no resize, no exit code)`);
    const pty = await adb.subprocess.noneProtocol.pty();
    state.pty = pty;
    pty.exited.catch(() => undefined);
  }
  if (state.closed) {
    await state.pty.kill();
    return;
  }
  const pty = state.pty;
  const input = pty.input.getWriter() as WritableStreamDefaultWriter<Uint8Array>;
  state.input = input;
  for (const chunk of state.earlyInput.splice(0)) input.write(chunk).catch(() => undefined);
  // Drain stdout to EOF first: the exit code is reported only after the last output has been sent.
  const reader = pty.output.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || state.closed) break;
      ws.send(value);
    }
  } catch (error) {
    if (!state.closed) log.debug(`${state.serial}: pty output ended: ${describe(error)}`);
  }
  if (state.closed) return;
  try {
    const code = await pty.exited;
    if (state.closed) return;
    const message: ShellServerMessage = { type: "exit", code: code ?? 0 };
    if (ws.readyState === 1) ws.send(JSON.stringify(message));
    state.closed = true;
    closeWith(ws, WsClose.NORMAL);
  } catch (error) {
    if (state.closed) return;
    state.closed = true;
    closeWith(ws, WsClose.SESSION_FAILED, describeForUser(error));
  }
}

function closeShell(state: ShellState): void {
  if (state.closed) return;
  state.closed = true;
  state.earlyInput.length = 0;
  void state.input?.close().catch(() => undefined);
  if (state.pty) void Promise.resolve(state.pty.kill()).catch(() => undefined);
}

export function registerShell(router: AppRouter, service: AdbService, services: AppServices): void {
  const log = services.log("shell");
  const live = new LiveSockets(services, (ws) => closeShell(ws.data.state as ShellState));
  router.ws(
    "/ws/shell",
    "auth",
    (ctx: RequestContext): ShellState => {
      const serial = ctx.url.searchParams.get("serial");
      if (!isSerial(serial)) throw new HttpError(400, "invalid serial");
      return { serial, starting: false, earlyInput: [], earlyInputBytes: 0, closed: false };
    },
    {
      open(ws: AppSocket) {
        live.add(ws);
      },
      message(ws: AppSocket, data: string | Buffer) {
        const state = ws.data.state as ShellState;
        if (state.closed) return;
        if (typeof data !== "string") {
          // Copy: the bytes outlive this callback (queued, or written asynchronously by Tango).
          const bytes = new Uint8Array(data);
          if (state.input) state.input.write(bytes).catch(() => undefined);
          else if (state.earlyInputBytes + bytes.length <= EARLY_INPUT_LIMIT_BYTES) {
            state.earlyInput.push(bytes);
            state.earlyInputBytes += bytes.length;
          }
          return;
        }
        const message = parseClientMessage(data);
        if (!message) return;
        if (message.type === "start") {
          if (state.starting) return;
          state.starting = true;
          void startPty(ws, state, service, message.cols, message.rows, log).catch((error: unknown) => {
            if (state.closed) return;
            log.warn(`${state.serial}: shell failed: ${describe(error)}`);
            closeShell(state);
            closeWith(ws, WsClose.SESSION_FAILED, describeForUser(error));
          });
        } else {
          if (state.pty instanceof AdbShellProtocolPtyProcess)
            void state.pty.resize(message.rows, message.cols).catch(() => undefined);
        }
      },
      close(ws: AppSocket) {
        live.delete(ws);
        closeShell(ws.data.state as ShellState);
      },
    },
  );
}
