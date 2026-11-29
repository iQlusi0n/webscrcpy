import { describe, expect, test } from "bun:test";
import { opensAsDirectory, PushWindow } from "../../src/app/filesClient.ts";
import type { FileEntry } from "../../src/common/protocol.ts";

/** Lets every already-queued continuation run, so "still pending" can be observed. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

/** Tracks whether a reserve() has resolved or rejected yet. */
function observe(p: Promise<void>): { state: () => "pending" | "resolved" | "rejected" } {
  let state: "pending" | "resolved" | "rejected" = "pending";
  p.then(
    () => {
      state = "resolved";
    },
    () => {
      state = "rejected";
    },
  );
  return { state: () => state };
}

describe("PushWindow", () => {
  test("sends freely up to the limit, then waits for an ack", async () => {
    const w = new PushWindow(100);
    await w.reserve(60);
    await w.reserve(40); // exactly at the limit is still allowed
    const blocked = observe(w.reserve(1));
    await settle();
    expect(blocked.state()).toBe("pending");

    expect(w.ack(1)).toBe(true);
    await settle();
    expect(blocked.state()).toBe("resolved");
  });

  test("an ack that frees too little keeps the sender waiting", async () => {
    const w = new PushWindow(100);
    await w.reserve(100);
    const blocked = observe(w.reserve(50));
    w.ack(49);
    await settle();
    expect(blocked.state()).toBe("pending");
    w.ack(50);
    await settle();
    expect(blocked.state()).toBe("resolved");
  });

  test("never lets unacknowledged bytes exceed the limit over a whole transfer", async () => {
    const limit = 4 * 64;
    const w = new PushWindow(limit);
    let sent = 0;
    let acked = 0;
    let worst = 0;
    let finished = false;
    const sender = (async () => {
      for (let i = 0; i < 100; i++) {
        await w.reserve(64);
        sent += 64;
        worst = Math.max(worst, sent - acked);
      }
      finished = true;
    })();
    // the "server" acknowledges in coarse steps, only what it has been sent
    while (!finished) {
      await settle();
      acked = Math.min(sent, acked + 128);
      w.ack(acked);
    }
    await sender;
    expect(sent).toBe(6400);
    expect(worst).toBeLessThanOrEqual(limit);
  });

  test("acked is monotonic and never ahead of what was sent", async () => {
    const w = new PushWindow(1000);
    await w.reserve(300);
    expect(w.ack(200)).toBe(true);
    expect(w.ack(100)).toBe(false); // stale
    expect(w.ack(200)).toBe(false); // repeated
    expect(w.acked).toBe(200);
    expect(w.ack(5000)).toBe(true); // clamped to sent
    expect(w.acked).toBe(300);
    expect(w.ack(Number.NaN)).toBe(false);
    expect(w.acked).toBe(300);
  });

  test("a failure wakes a blocked sender and refuses every later chunk", async () => {
    const w = new PushWindow(10);
    await w.reserve(10);
    const blocked = w.reserve(10);
    const boom = new Error("device full");
    w.fail(boom);
    await expect(blocked).rejects.toBe(boom);
    // even with room in the window, nothing more may be sent
    w.ack(10);
    await expect(w.reserve(1)).rejects.toBe(boom);
    // the first failure is the one reported
    w.fail(new Error("socket closed"));
    expect(w.failure).toBe(boom);
  });
});

describe("opensAsDirectory", () => {
  const base: FileEntry = { name: "x", mode: 0, size: 0, mtime: 0, isDir: false, isLink: false };

  test("directories and links that resolve to directories are entered", () => {
    expect(opensAsDirectory({ ...base, isDir: true })).toBe(true);
    expect(opensAsDirectory({ ...base, isLink: true, linkTargetIsDir: true })).toBe(true);
  });

  test("files, file links and links with no resolved target are not", () => {
    expect(opensAsDirectory(base)).toBe(false);
    expect(opensAsDirectory({ ...base, isLink: true, linkTargetIsDir: false })).toBe(false);
    expect(opensAsDirectory({ ...base, isLink: true })).toBe(false);
    expect(opensAsDirectory({ ...base, linkTargetIsDir: true })).toBe(false);
  });
});
