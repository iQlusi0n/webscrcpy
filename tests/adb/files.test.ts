import { describe, expect, test } from "bun:test";
import { FILES_BINARY_PREFIX, FILES_CHUNK_SIZE, FILES_PUSH_WINDOW, type FilesResponse } from "@common/protocol.ts";
import type { AdbSync, AdbSyncStat } from "@yume-chan/adb";
import { registerFiles } from "../../src/server/adb/files.ts";
import type { AdbService } from "../../src/server/adb/service.ts";
import type { AppRouter, AppServices, AppSocket, RequestContext, WsHandlers } from "../../src/server/app.ts";

const STAT = { mode: 0o100644, size: 3n, mtime: 1n } as AdbSyncStat;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface FakeSync {
  sync: AdbSync;
  disposed: number;
  lstatCalls: string[];
  lstatResults: (AdbSyncStat | Error | Promise<AdbSyncStat>)[];
  writeCalls: number;
  writeDone: Deferred<void>;
}

function fakeSync(): FakeSync {
  const fake: FakeSync = {
    sync: {} as AdbSync,
    disposed: 0,
    lstatCalls: [],
    lstatResults: [],
    writeCalls: 0,
    writeDone: deferred<void>(),
  };
  fake.sync = {
    async lstat(path: string) {
      fake.lstatCalls.push(path);
      const next = fake.lstatResults.shift() ?? STAT;
      if (next instanceof Error) throw next;
      return next;
    },
    write() {
      fake.writeCalls += 1;
      return fake.writeDone.promise;
    },
    // a download that never delivers: it holds the socket until cancelled
    read: () => new ReadableStream<Uint8Array>(),
    async dispose() {
      fake.disposed += 1;
    },
  } as unknown as AdbSync;
  return fake;
}

interface Harness {
  sent: FilesResponse[];
  syncs: FakeSync[];
  /** called for every `sync:` socket the endpoint opens, before it is used */
  hooks: { onSync?: (fake: FakeSync) => void };
  /** resolve to let `getAdb` complete */
  gate: Deferred<void>;
  send(request: object): Promise<void>;
  /** one binary push frame of `length` payload bytes for request `id` */
  binary(id: number, length: number): Promise<void>;
  flush(): Promise<void>;
}

function harness(): Harness {
  let registered: { prepare: (ctx: RequestContext) => unknown; handlers: WsHandlers } | undefined;
  const router: AppRouter = {
    route() {},
    ws(_path, _gate, prepare, handlers) {
      registered = { prepare, handlers };
    },
  };
  const log = { info() {}, warn() {}, error() {}, debug() {} };
  const services = { log: () => log } as unknown as AppServices;
  const syncs: FakeSync[] = [];
  const hooks: Harness["hooks"] = {};
  const gate = deferred<void>();
  const service = {
    getAdb: async () => {
      await gate.promise;
      return {
        sync: async () => {
          const next = fakeSync();
          hooks.onSync?.(next);
          syncs.push(next);
          return next.sync;
        },
      };
    },
  } as unknown as AdbService;
  registerFiles(router, service, services);
  if (!registered) throw new Error("registerFiles did not register a ws endpoint");
  const { prepare, handlers } = registered;

  const sent: FilesResponse[] = [];
  const ws = {
    readyState: 1,
    data: { kind: "files", state: undefined as unknown },
    send(message: string | Uint8Array) {
      if (typeof message === "string") sent.push(JSON.parse(message) as FilesResponse);
    },
    getBufferedAmount: () => 0,
    close() {},
  } as unknown as AppSocket;
  // prepare() builds the per-socket state exactly like the real upgrade path
  ws.data.state = prepare({ url: new URL("http://localhost/ws/files?serial=ABC123") } as RequestContext);
  void handlers.open(ws);
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  };
  return {
    sent,
    syncs,
    hooks,
    gate,
    async send(request) {
      await handlers.message(ws, JSON.stringify(request));
      await flush();
    },
    async binary(id, length) {
      const frame = Buffer.alloc(FILES_BINARY_PREFIX + length);
      frame.writeUInt32LE(id, 0);
      await handlers.message(ws, frame);
      await flush();
    },
    flush,
  };
}

describe("/ws/files sync lifecycle", () => {
  test("a failed op disposes the sync socket and the next request opens a fresh one", async () => {
    const h = harness();
    h.gate.resolve();
    await h.send({ id: 1, op: "stat", path: "/sdcard/a" });
    expect(h.syncs).toHaveLength(1);
    const first = h.syncs[0];
    if (!first) throw new Error("no sync");
    expect(h.sent.at(-1)).toMatchObject({ id: 1, type: "stat" });

    first.lstatResults.push(new Error("FAIL: permission denied"));
    await h.send({ id: 2, op: "stat", path: "/data/secret" });
    expect(h.sent.at(-1)).toMatchObject({ id: 2, type: "error" });
    expect(first.disposed).toBe(1);

    await h.send({ id: 3, op: "stat", path: "/sdcard/b" });
    expect(h.syncs).toHaveLength(2);
    expect(h.sent.at(-1)).toMatchObject({ id: 3, type: "stat" });
  });

  test("request ids are reserved before the sync socket is ready", async () => {
    const h = harness();
    await h.send({ id: 7, op: "stat", path: "/sdcard/a" });
    await h.send({ id: 7, op: "stat", path: "/sdcard/a" });
    expect(h.sent).toEqual([{ id: 7, type: "error", message: "request id already in flight" }]);

    // cancel while still pending: the op never runs and the id is free again
    await h.send({ id: 7, op: "cancel" });
    h.gate.resolve();
    await h.flush();
    expect(h.syncs[0]?.lstatCalls ?? []).toEqual([]);

    await h.send({ id: 7, op: "stat", path: "/sdcard/c" });
    expect(h.sent.at(-1)).toMatchObject({ id: 7, type: "stat" });
  });

  test("cancelling a push aborts it silently and reopens the sync socket", async () => {
    const h = harness();
    h.gate.resolve();
    await h.send({ id: 4, op: "push", path: "/sdcard/up.bin", size: 10 });
    expect(h.sent.at(-1)).toEqual({ id: 4, type: "ready" });
    const first = h.syncs[0];
    if (!first) throw new Error("no sync");
    expect(first.writeCalls).toBe(1);

    await h.send({ id: 4, op: "cancel" });
    first.writeDone.reject(new Error("aborted"));
    await h.flush();
    expect(first.disposed).toBe(1);
    expect(h.sent.filter((m) => m.id === 4 && m.type === "error")).toEqual([]);

    await h.send({ id: 5, op: "stat", path: "/sdcard/a" });
    expect(h.syncs).toHaveLength(2);
    expect(h.sent.at(-1)).toMatchObject({ id: 5, type: "stat" });
  });

  test("a transfer queued behind a cancelled one is failed instead of hanging", async () => {
    const h = harness();
    h.gate.resolve();
    await h.send({ id: 4, op: "push", path: "/sdcard/up.bin", size: 10 });
    // the download waits on the socket the upload is holding
    await h.send({ id: 5, op: "pull", path: "/sdcard/a" });
    expect(h.syncs).toHaveLength(1);
    expect(h.sent.filter((m) => m.id === 5)).toEqual([]);

    await h.send({ id: 4, op: "cancel" });
    expect(h.sent.filter((m) => m.id === 5)).toMatchObject([{ id: 5, type: "error" }]);

    // the id is free again and runs on a fresh socket
    await h.send({ id: 5, op: "stat", path: "/sdcard/a" });
    expect(h.sent.at(-1)).toMatchObject({ id: 5, type: "stat" });
  });

  test("browsing does not wait behind a transfer", async () => {
    const h = harness();
    h.gate.resolve();
    await h.send({ id: 4, op: "push", path: "/sdcard/up.bin", size: 10 });
    await h.send({ id: 5, op: "stat", path: "/sdcard/a" });
    // answered while the upload is still open, from a socket of its own
    expect(h.sent.at(-1)).toMatchObject({ id: 5, type: "stat" });
    expect(h.syncs.map((s) => [s.writeCalls, s.lstatCalls.length])).toEqual([
      [1, 0],
      [0, 1],
    ]);
  });

  test("a socket that died while idle is replaced and the request repeated", async () => {
    const h = harness();
    h.gate.resolve();
    await h.send({ id: 1, op: "stat", path: "/sdcard/a" });
    // the device dropped off and came back: the kept socket is dead, a new one works
    h.syncs[0]?.lstatResults.push(new Error("This socket has been ended by the other party"));
    await h.send({ id: 2, op: "stat", path: "/sdcard/a" });
    expect(h.sent.map((m) => [m.id, m.type])).toEqual([
      [1, "stat"],
      [2, "stat"],
    ]);
    expect(h.syncs.map((s) => s.disposed)).toEqual([1, 0]);
  });

  test("an upload is not started on a socket that died after the previous transfer", async () => {
    const h = harness();
    h.gate.resolve();
    await h.send({ id: 1, op: "push", path: "/sdcard/a.bin", size: 3 });
    await h.binary(1, 3);
    h.syncs[0]?.writeDone.resolve();
    await h.send({ id: 1, op: "push-end" });
    expect(h.sent.at(-1)).toEqual({ id: 1, type: "done" });

    h.syncs[0]?.lstatResults.push(new Error("ExactReadable ended"));
    await h.send({ id: 2, op: "push", path: "/sdcard/b.bin", size: 3 });
    await h.flush();
    // the browser is told to send only once a working socket is there
    expect(h.sent.at(-1)).toEqual({ id: 2, type: "ready" });
    expect(h.syncs.map((s) => s.writeCalls)).toEqual([1, 1]);
  });

  test("a device that is really gone is reported once, in plain words", async () => {
    const h = harness();
    h.gate.resolve();
    h.hooks.onSync = (fake) => fake.lstatResults.push(new Error("ExactReadable ended"));
    await h.send({ id: 1, op: "stat", path: "/sdcard/a" });
    await h.flush(); // the repeat opens a second socket
    expect(h.sent).toEqual([{ id: 1, type: "error", message: "the connection to the device was lost" }]);
    expect(h.syncs).toHaveLength(2); // one repeat, not a loop
  });

  test("a refusal by the device is not repeated", async () => {
    const h = harness();
    h.gate.resolve();
    h.hooks.onSync = (fake) => fake.lstatResults.push(new Error("Permission denied"));
    await h.send({ id: 1, op: "stat", path: "/data/secret" });
    expect(h.sent).toEqual([{ id: 1, type: "error", message: "Permission denied" }]);
    expect(h.syncs).toHaveLength(1);
  });

  test("an upload must be exactly as long as it announced", async () => {
    const h = harness();
    h.gate.resolve();
    await h.send({ id: 4, op: "push", path: "/sdcard/long.bin", size: 10 });
    await h.binary(4, 11);
    expect(h.sent.at(-1)).toEqual({
      id: 4,
      type: "error",
      message: "upload is larger than the 10 bytes it announced",
    });

    await h.send({ id: 5, op: "push", path: "/sdcard/short.bin", size: 10 });
    await h.binary(5, 4);
    await h.send({ id: 5, op: "push-end" });
    expect(h.sent.at(-1)).toEqual({ id: 5, type: "error", message: "upload ended after 4 of 10 bytes" });
    // neither is left to pass for a complete file: both sockets were dropped mid-transfer
    expect(h.syncs.map((s) => s.disposed)).toEqual([1, 1]);
  });

  test("a refused request is answered under its own id", async () => {
    const h = harness();
    h.gate.resolve();
    await h.send({ id: 9, op: "list", path: "not/absolute" });
    await h.send({ id: 10, op: "push", path: "/sdcard/x", size: 1.5 });
    await h.send({ id: 11, op: "format" });
    expect(h.sent).toEqual([9, 10, 11].map((id) => ({ id, type: "error", message: "malformed request" })));
    expect(h.syncs).toEqual([]);
  });

  test("an uploader that ignores the ack window is failed, not buffered without bound", async () => {
    const h = harness();
    h.gate.resolve();
    await h.send({ id: 6, op: "push", path: "/sdcard/big.bin", size: 64 * 1024 * 1024 });
    expect(h.sent.at(-1)).toEqual({ id: 6, type: "ready" });
    // the fake device never reads, so nothing is ever acknowledged
    const frames = (2 * FILES_PUSH_WINDOW) / FILES_CHUNK_SIZE;
    for (let i = 0; i < frames; i += 1) await h.binary(6, FILES_CHUNK_SIZE);
    expect(h.sent.filter((m) => m.type === "error")).toEqual([]);
    await h.binary(6, FILES_CHUNK_SIZE);
    expect(h.sent.at(-1)).toMatchObject({ id: 6, type: "error" });
    expect(h.syncs[0]?.disposed).toBe(1);
  });
});
