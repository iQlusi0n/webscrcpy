/**
 * The one browser client for `/ws/files` (protocol.ts FilesRequest/FilesResponse): a request/response
 * multiplexer over a single socket, shared by the file browser and by drag-and-drop push on the
 * stream view. Binary frames carry a u32 LE request id followed by at most FILES_CHUNK_SIZE bytes.
 */
import type { FileEntry, FilesPushEnd, FilesRequest, FilesResponse } from "@common/protocol.ts";
import { FILES_BINARY_PREFIX, FILES_CHUNK_SIZE, FILES_PUSH_WINDOW } from "@common/protocol.ts";
import { wsUrl } from "./api.ts";

/** A symlink reports `isDir: false`; the server resolves its target so it can be entered or downloaded. */
export function opensAsDirectory(entry: FileEntry): boolean {
  return entry.isDir || (entry.isLink && entry.linkTargetIsDir === true);
}

/**
 * Flow control for one push. The server's `progress.bytes` acknowledges bytes already written to
 * the device; the sender keeps `sent - acked` within `limit` so a fast browser cannot pile the
 * file up in server memory. Free of DOM and sockets so it is testable.
 */
export class PushWindow {
  private sent = 0;
  private ackedBytes = 0;
  private error: Error | null = null;
  /** set while a reserve() is blocked; resolved by the next ack or failure */
  private wake: { promise: Promise<void>; resolve(): void } | null = null;

  constructor(private readonly limit: number = FILES_PUSH_WINDOW) {}

  /** Bytes the server has confirmed written; never decreases and never exceeds what was sent. */
  get acked(): number {
    return this.ackedBytes;
  }

  get failure(): Error | null {
    return this.error;
  }

  /** Records a server `progress`; false when it is stale or repeated and changed nothing. */
  ack(bytes: number): boolean {
    const next = Math.min(bytes, this.sent);
    if (!(next > this.ackedBytes)) return false;
    this.ackedBytes = next;
    this.notify();
    return true;
  }

  /** The push is over (server `error`, socket closed); every current and later reserve() rejects. */
  fail(err: Error): void {
    this.error ??= err;
    this.notify();
  }

  /** Resolves once `bytes` more fit in the window and counts them as sent; rejects after fail(). */
  async reserve(bytes: number): Promise<void> {
    for (;;) {
      if (this.error) throw this.error;
      if (this.sent + bytes - this.ackedBytes <= this.limit) {
        this.sent += bytes;
        return;
      }
      this.wake ??= Promise.withResolvers<void>();
      await this.wake.promise;
    }
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = null;
    wake?.resolve();
  }
}

interface Pending {
  onText(msg: FilesResponse): void;
  onBinary?(chunk: Uint8Array<ArrayBuffer>): void;
}

export class FilesClient {
  private ws: WebSocket | null;
  private nextId = 1;
  /** requests the server still holds; an entry leaves on its terminal response, on cancel, or on close */
  private readonly pending = new Map<number, Pending>();
  private readonly ready: Promise<void>;

  /** `onClosed` gets the close reason, or "" for a clean close. */
  constructor(serial: string, onClosed: (reason: string) => void) {
    const ws = new WebSocket(wsUrl("/ws/files", { serial }));
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    const ready = Promise.withResolvers<void>();
    ready.promise.catch(() => undefined);
    this.ready = ready.promise;
    ws.addEventListener("open", () => ready.resolve());
    ws.addEventListener("message", (ev) => this.onMessage(ev.data));
    ws.addEventListener("close", (ev) => {
      const message = ev.reason || `files channel closed (${ev.code})`;
      ready.reject(new Error(message));
      this.ws = null;
      const orphaned = [...this.pending.values()];
      this.pending.clear();
      for (const p of orphaned) p.onText({ id: 0, type: "error", message });
      onClosed(ev.reason || (ev.code === 1000 ? "" : `connection closed (${ev.code})`));
    });
  }

  close(): void {
    this.ws?.close();
  }

  private onMessage(data: unknown): void {
    if (data instanceof ArrayBuffer) {
      if (data.byteLength < FILES_BINARY_PREFIX) return;
      const id = new DataView(data).getUint32(0, true);
      this.pending.get(id)?.onBinary?.(new Uint8Array(data, FILES_BINARY_PREFIX));
      return;
    }
    if (typeof data !== "string") return;
    let msg: FilesResponse;
    try {
      msg = JSON.parse(data) as FilesResponse;
    } catch {
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    if (msg.type === "done" || msg.type === "error" || msg.type === "list" || msg.type === "stat")
      this.pending.delete(msg.id);
    p.onText(msg);
  }

  private async send(req: FilesRequest | FilesPushEnd): Promise<void> {
    await this.ready;
    if (!this.ws) throw new Error("files channel closed");
    this.ws.send(JSON.stringify(req));
  }

  /**
   * Gives up on a request from this side. The pending entry is the "server still holds it" flag,
   * so `cancel` goes out exactly once and never for a request the server already ended.
   */
  private cancel(id: number): void {
    if (!this.pending.delete(id)) return;
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    const req: FilesRequest = { id, op: "cancel" };
    this.ws.send(JSON.stringify(req));
  }

  list(path: string): Promise<FileEntry[]> {
    const id = this.nextId++;
    const { promise, resolve, reject } = Promise.withResolvers<FileEntry[]>();
    this.pending.set(id, {
      onText: (msg) => {
        if (msg.type === "list") resolve(msg.entries);
        else if (msg.type === "error") reject(new Error(msg.message));
      },
    });
    this.send({ id, op: "list", path }).catch((err: unknown) => {
      this.pending.delete(id);
      reject(err);
    });
    return promise;
  }

  stat(path: string): Promise<FileEntry> {
    const id = this.nextId++;
    const { promise, resolve, reject } = Promise.withResolvers<FileEntry>();
    this.pending.set(id, {
      onText: (msg) => {
        if (msg.type === "stat") resolve(msg.entry);
        else if (msg.type === "error") reject(new Error(msg.message));
      },
    });
    this.send({ id, op: "stat", path }).catch((err: unknown) => {
      this.pending.delete(id);
      reject(err);
    });
    return promise;
  }

  /**
   * Streams a remote file to `write` in arrival order and resolves once the server said `done` and
   * the last write settled. A failing `write` cancels the pull. `onProgress` gets bytes received.
   */
  pull(
    path: string,
    write: (chunk: Uint8Array<ArrayBuffer>) => void | Promise<void>,
    onProgress: (bytes: number) => void,
  ): Promise<void> {
    const id = this.nextId++;
    const result = Promise.withResolvers<void>();
    let received = 0;
    let writes: Promise<void> = Promise.resolve();
    const fail = (err: unknown): void => {
      this.cancel(id);
      result.reject(err);
    };
    this.pending.set(id, {
      onBinary: (chunk) => {
        received += chunk.byteLength;
        onProgress(received);
        writes = writes.then(() => write(chunk));
        writes.catch(fail);
      },
      onText: (msg) => {
        if (msg.type === "done") writes.then(() => result.resolve(), fail);
        else if (msg.type === "error") result.reject(new Error(msg.message));
      },
    });
    this.send({ id, op: "pull", path }).catch(fail);
    return result.promise;
  }

  /**
   * Uploads `file` to `path` and resolves on the server's `done`. `onProgress` gets the bytes the
   * server acknowledged (written to the device), which only ever grows.
   */
  async push(path: string, file: File, onProgress: (ackedBytes: number) => void): Promise<void> {
    const id = this.nextId++;
    const flow = new PushWindow();
    const ready = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    ready.promise.catch(() => undefined);
    done.promise.catch(() => undefined);
    this.pending.set(id, {
      onText: (msg) => {
        if (msg.type === "ready") ready.resolve();
        else if (msg.type === "done") done.resolve();
        else if (msg.type === "progress") {
          if (flow.ack(msg.bytes)) onProgress(flow.acked);
        } else if (msg.type === "error") {
          const err = new Error(msg.message);
          flow.fail(err);
          ready.reject(err);
          done.reject(err);
        }
      },
    });
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      await this.send({ id, op: "push", path, size: file.size });
      await ready.promise;
      reader = file.stream().getReader();
      for (;;) {
        const { value, done: eof } = await reader.read();
        if (eof) break;
        for (let off = 0; off < value.byteLength; off += FILES_CHUNK_SIZE) {
          const chunk = value.subarray(off, Math.min(off + FILES_CHUNK_SIZE, value.byteLength));
          // Waits for acks while the window is full, and throws as soon as the push has failed so
          // nothing more is read or sent for an upload the server already dropped.
          await flow.reserve(chunk.byteLength);
          if (this.ws?.readyState !== WebSocket.OPEN) throw new Error("files channel closed");
          const frame = new Uint8Array(FILES_BINARY_PREFIX + chunk.byteLength);
          new DataView(frame.buffer).setUint32(0, id, true);
          frame.set(chunk, FILES_BINARY_PREFIX);
          this.ws.send(frame);
        }
      }
      if (flow.failure) throw flow.failure;
      await this.send({ id, op: "push-end" });
      await done.promise;
    } catch (err) {
      void reader?.cancel().catch(() => undefined);
      this.cancel(id);
      throw err;
    }
  }
}
