/**
 * `/ws/files?serial=…` — file browser over ADB `sync:` (list/stat/pull/push). One AdbSync per
 * socket; one in-flight operation per request id. Wire shapes: protocol.ts FilesRequest/Response.
 */

import {
  FILES_BINARY_PREFIX,
  FILES_CHUNK_SIZE,
  FILES_PUSH_WINDOW,
  type FileEntry,
  type FilesPushEnd,
  type FilesRequest,
  type FilesResponse,
} from "@common/protocol.ts";
import { isDevicePath, isSerial } from "@common/validate.ts";
import type { AdbSync, AdbSyncStat } from "@yume-chan/adb";
import { TransformStream as TangoTransformStream, type WritableStreamDefaultWriter } from "@yume-chan/stream-extra";
import {
  type AppRouter,
  type AppServices,
  type AppSocket,
  HttpError,
  type Logger,
  type RequestContext,
} from "../app.ts";
import { type AdbService, describe } from "./service.ts";
import { DrainWaiter, LiveSockets } from "./ws.ts";

const PULL_BACKPRESSURE_BYTES = 1024 * 1024;
const PUSH_PROGRESS_BYTES = 256 * 1024;
const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;

/** The (possibly still opening) `sync:` socket an operation runs on; identity tells resets apart. */
type SyncHandle = Promise<AdbSync>;

interface PushOp {
  kind: "push";
  sync: SyncHandle;
  writer: WritableStreamDefaultWriter<Uint8Array>;
  /** bytes accepted from the browser, written or still queued */
  received: number;
  /** bytes handed to the sync socket (resolved writes), reported as `progress` */
  written: number;
  lastProgress: number;
  cancelled: boolean;
}
interface PullOp {
  kind: "pull";
  sync: SyncHandle;
  cancel(): void;
}
/** Reserved synchronously when the request arrives; replaced once the sync socket is ready. */
interface PendingOp {
  kind: "pending";
  sync: SyncHandle;
}
type FileOp = PushOp | PullOp | PendingOp;

interface FilesState {
  serial: string;
  sync?: SyncHandle;
  ops: Map<number, FileOp>;
  drain: DrainWaiter;
  closed: boolean;
}

export function toFileEntry(name: string, stat: AdbSyncStat): FileEntry {
  const type = stat.mode & S_IFMT;
  return {
    name,
    mode: stat.mode,
    size: Number(stat.size),
    mtime: Number(stat.mtime),
    isDir: type === S_IFDIR,
    isLink: type === S_IFLNK,
  };
}

function parseRequest(text: string): FilesRequest | FilesPushEnd | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { id, op, path, size } = parsed as Record<string, unknown>;
  if (typeof id !== "number" || !Number.isInteger(id) || id < 0 || id > 0xffff_ffff) return undefined;
  switch (op) {
    case "cancel":
    case "push-end":
      return { id, op };
    case "list":
    case "stat":
    case "pull":
      return isDevicePath(path) ? { id, op, path } : undefined;
    case "push":
      return isDevicePath(path) && typeof size === "number" && size >= 0 ? { id, op, path, size } : undefined;
    default:
      return undefined;
  }
}

function send(ws: AppSocket, response: FilesResponse): void {
  if (ws.readyState === 1) ws.send(JSON.stringify(response));
}

function prefixed(id: number, chunk: Uint8Array): Uint8Array {
  const frame = new Uint8Array(FILES_BINARY_PREFIX + chunk.byteLength);
  new DataView(frame.buffer).setUint32(0, id, true);
  frame.set(chunk, FILES_BINARY_PREFIX);
  return frame;
}

function syncFor(state: FilesState, service: AdbService): SyncHandle {
  if (!state.sync) {
    const opening = service.getAdb(state.serial).then((adb) => adb.sync());
    state.sync = opening;
    opening.catch(() => {
      if (state.sync === opening) state.sync = undefined;
    });
  }
  return state.sync;
}

/**
 * adbd ends the `sync:` session after any FAIL, and a cancelled transfer leaves Tango's socket
 * lock held, so the socket `used` by the operation that went wrong is dropped; the next request
 * opens a fresh one. Every other operation still bound to that socket is waiting on a lock that
 * will never be released, so each is failed here instead of hanging.
 */
function resetSync(ws: AppSocket, state: FilesState, used: SyncHandle, causeId: number): void {
  if (state.sync === used) state.sync = undefined;
  void used.then((sync) => sync.dispose()).catch(() => undefined);
  for (const [id, op] of [...state.ops]) {
    if (id === causeId || op.sync !== used) continue;
    state.ops.delete(id);
    abortOp(op, "transfer channel reset");
    send(ws, { id, type: "error", message: "interrupted: another transfer on this channel failed or was cancelled" });
  }
}

function abortOp(op: FileOp, reason: string): void {
  if (op.kind === "pull") op.cancel();
  else if (op.kind === "push") {
    op.cancelled = true;
    void op.writer.abort(new Error(reason)).catch(() => undefined);
  }
}

/** Whether a symlink points at a directory; false when it dangles or cannot be resolved. */
async function linkTargetIsDir(sync: AdbSync, path: string): Promise<boolean> {
  try {
    // stat follows links but needs stat_v2; older adbd resolves the link when asked for "<path>/".
    const target = sync.supportsStat ? await sync.stat(path) : await sync.lstat(`${path}/`);
    return (target.mode & S_IFMT) === S_IFDIR;
  } catch {
    return false;
  }
}

async function listEntries(sync: AdbSync, path: string): Promise<FileEntry[]> {
  const entries: FileEntry[] = [];
  for await (const entry of sync.opendir(path)) {
    if (entry.name === "." || entry.name === "..") continue;
    entries.push(toFileEntry(entry.name, entry));
  }
  // The sync socket handles one request at a time, so links are resolved after the listing.
  const base = path.endsWith("/") ? path : `${path}/`;
  for (const entry of entries) {
    if (entry.isLink) entry.linkTargetIsDir = await linkTargetIsDir(sync, base + entry.name);
  }
  return entries;
}

async function statEntry(sync: AdbSync, path: string): Promise<FileEntry> {
  const stat = await sync.lstat(path);
  return toFileEntry(path === "/" ? "/" : path.slice(path.lastIndexOf("/") + 1), stat);
}

async function handlePull(
  ws: AppSocket,
  state: FilesState,
  used: SyncHandle,
  sync: AdbSync,
  id: number,
  path: string,
): Promise<void> {
  const reader = sync.read(path).getReader();
  let cancelled = false;
  state.ops.set(id, {
    kind: "pull",
    sync: used,
    cancel() {
      cancelled = true;
      void reader.cancel().catch(() => undefined);
    },
  });
  // No cleanup here on failure: `dispatch` reports the error and resets the socket, and it
  // recognises the op as still ours only while it is registered.
  for (;;) {
    const { done, value } = await reader.read();
    if (done || cancelled || state.closed) break;
    for (let offset = 0; offset < value.byteLength; offset += FILES_CHUNK_SIZE) {
      await state.drain.waitBelow(ws, PULL_BACKPRESSURE_BYTES);
      if (cancelled || state.closed) return;
      ws.send(prefixed(id, value.subarray(offset, Math.min(offset + FILES_CHUNK_SIZE, value.byteLength))));
    }
  }
  if (cancelled || state.closed) return;
  state.ops.delete(id);
  send(ws, { id, type: "done" });
}

function handlePush(
  ws: AppSocket,
  state: FilesState,
  used: SyncHandle,
  sync: AdbSync,
  id: number,
  path: string,
  log: Logger,
): void {
  const pipe = new TangoTransformStream<Uint8Array, Uint8Array>();
  const writer = pipe.writable.getWriter() as WritableStreamDefaultWriter<Uint8Array>;
  const op: PushOp = { kind: "push", sync: used, writer, received: 0, written: 0, lastProgress: 0, cancelled: false };
  void sync
    .write({ filename: path, file: pipe.readable, permission: 0o644, mtime: Math.floor(Date.now() / 1000) })
    .then(() => {
      if (state.ops.get(id) !== op) return;
      send(ws, { id, type: "progress", bytes: op.written });
      send(ws, { id, type: "done" });
    })
    .catch((error: unknown) => {
      void writer.abort(error).catch(() => undefined);
      if (op.cancelled) return;
      log.warn(`${state.serial}: push to ${path} failed: ${describe(error)}`);
      send(ws, { id, type: "error", message: describe(error) });
      resetSync(ws, state, used, id);
    })
    .finally(() => {
      if (state.ops.get(id) === op) state.ops.delete(id);
    });
  state.ops.set(id, op);
  send(ws, { id, type: "ready" });
}

/**
 * Binary push frame. Bun does not wait for an async `message` handler, so awaiting the write
 * here orders nothing and throttles nobody: flow control is the ack window in protocol.ts, and
 * an uploader that ignores it is failed instead of being buffered without bound.
 */
function pushChunk(ws: AppSocket, state: FilesState, op: PushOp, id: number, chunk: Uint8Array): void {
  op.received += chunk.byteLength;
  if (op.received - op.written > 2 * FILES_PUSH_WINDOW) {
    send(ws, { id, type: "error", message: "upload ignored flow control (too many unacknowledged bytes)" });
    cancelOp(ws, state, id, op, "flow control violated");
    return;
  }
  op.writer.write(chunk.slice()).then(
    () => {
      op.written += chunk.byteLength;
      if (op.written - op.lastProgress >= PUSH_PROGRESS_BYTES) {
        op.lastProgress = op.written;
        send(ws, { id, type: "progress", bytes: op.written });
      }
    },
    () => undefined,
  );
}

function cancelOp(ws: AppSocket, state: FilesState, id: number, op: FileOp, reason: string): void {
  state.ops.delete(id);
  abortOp(op, reason);
  // A transfer leaves the sync socket mid-stream; start over rather than wait it out.
  if (op.kind !== "pending") resetSync(ws, state, op.sync, id);
}

async function dispatch(
  ws: AppSocket,
  state: FilesState,
  service: AdbService,
  request: FilesRequest | FilesPushEnd,
  log: Logger,
): Promise<void> {
  const { id } = request;
  const existing = state.ops.get(id);
  if (request.op === "cancel") {
    if (existing) cancelOp(ws, state, id, existing, "cancelled");
    return;
  }
  if (request.op === "push-end") {
    if (existing?.kind !== "push") return;
    await existing.writer.close().catch(() => undefined);
    return;
  }
  if (existing) {
    send(ws, { id, type: "error", message: "request id already in flight" });
    return;
  }
  const used = syncFor(state, service);
  const pending: PendingOp = { kind: "pending", sync: used };
  state.ops.set(id, pending);
  try {
    const sync = await used;
    // cancelled, failed by a reset, or socket closed while the sync socket was opening
    if (state.ops.get(id) !== pending) return;
    switch (request.op) {
      case "list": {
        const entries = await listEntries(sync, request.path);
        if (state.ops.get(id) !== pending) return;
        state.ops.delete(id);
        send(ws, { id, type: "list", entries });
        break;
      }
      case "stat": {
        const entry = await statEntry(sync, request.path);
        if (state.ops.get(id) !== pending) return;
        state.ops.delete(id);
        send(ws, { id, type: "stat", entry });
        break;
      }
      case "pull":
        await handlePull(ws, state, used, sync, id, request.path);
        break;
      case "push":
        handlePush(ws, state, used, sync, id, request.path, log);
        break;
    }
  } catch (error) {
    // an op no longer registered under this socket was already answered by a cancel or a reset
    if (state.ops.get(id)?.sync !== used) return;
    state.ops.delete(id);
    if (state.closed) return;
    send(ws, { id, type: "error", message: describe(error) });
    resetSync(ws, state, used, id);
  }
}

function closeState(ws: AppSocket, state: FilesState): void {
  if (state.closed) return;
  state.closed = true;
  for (const [id, op] of [...state.ops]) cancelOp(ws, state, id, op, "socket closed");
  state.ops.clear();
  const sync = state.sync;
  state.sync = undefined;
  void sync?.then((value) => value.dispose()).catch(() => undefined);
}

export function registerFiles(router: AppRouter, service: AdbService, services: AppServices): void {
  const log = services.log("files");
  const live = new LiveSockets(services, (ws) => closeState(ws, ws.data.state as FilesState));
  router.ws(
    "/ws/files",
    "auth",
    (ctx: RequestContext): FilesState => {
      const serial = ctx.url.searchParams.get("serial");
      if (!isSerial(serial)) throw new HttpError(400, "invalid serial");
      return { serial, ops: new Map(), drain: new DrainWaiter(), closed: false };
    },
    {
      open(ws: AppSocket) {
        live.add(ws);
      },
      message(ws: AppSocket, data: string | Buffer) {
        const state = ws.data.state as FilesState;
        if (state.closed) return;
        if (typeof data === "string") {
          const request = parseRequest(data);
          if (!request) {
            send(ws, { id: -1, type: "error", message: "malformed request" });
            return;
          }
          void dispatch(ws, state, service, request, log);
          return;
        }
        if (data.byteLength < FILES_BINARY_PREFIX) return;
        const id = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0, true);
        const op = state.ops.get(id);
        if (op?.kind !== "push") return;
        const chunk = new Uint8Array(
          data.buffer,
          data.byteOffset + FILES_BINARY_PREFIX,
          data.byteLength - FILES_BINARY_PREFIX,
        );
        pushChunk(ws, state, op, id, chunk);
      },
      drain(ws: AppSocket) {
        (ws.data.state as FilesState).drain.onDrain();
      },
      close(ws: AppSocket) {
        live.delete(ws);
        closeState(ws, ws.data.state as FilesState);
      },
    },
  );
}
