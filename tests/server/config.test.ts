import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../src/server/config.ts";

describe("loadConfig", () => {
  const made: string[] = [];
  const tempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "wsc-cfg-"));
    made.push(dir);
    return dir;
  };
  afterAll(() => {
    for (const dir of made) rmSync(dir, { recursive: true, force: true });
  });

  test("AUTH_PASSWORD is used verbatim; blank means unset", () => {
    const DATA_ROOT = tempDir();
    expect(loadConfig({ DATA_ROOT, AUTH_PASSWORD: " pw with spaces " }).authPasswordFromEnv).toBe(" pw with spaces ");
    expect(loadConfig({ DATA_ROOT, AUTH_PASSWORD: "   " }).authPasswordFromEnv).toBeUndefined();
  });

  test("creates the data root owner-only", () => {
    const DATA_ROOT = join(tempDir(), "nested", "root");
    loadConfig({ DATA_ROOT });
    expect(statSync(DATA_ROOT).mode & 0o777).toBe(0o700);
  });
});
