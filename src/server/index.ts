/**
 * webscrcpy server entrypoint: config → log → db → router → core routes → adb module → listen.
 * `webscrcpy --healthcheck` probes a running instance instead (Docker HEALTHCHECK, no curl).
 */
import { join } from "node:path";
import scrcpyServerAsset from "../../assets/scrcpy-server" with { type: "file" };
import pkg from "../../package.json" with { type: "json" };
import { registerAdb } from "./adb/index.ts";
import type { AdbHandle, AppServices } from "./app.ts";
import { AuthService } from "./auth/index.ts";
import { registerCallAudio } from "./callaudio/index.ts";
import { loadConfig } from "./config.ts";
import { backupDatabase, createStores, DB_BACKUP_FILE_NAME, DB_FILE_NAME, openDatabase } from "./db/index.ts";
import { Router } from "./http.ts";
import { log } from "./log.ts";
import { registerAuthRoutes } from "./routes/auth.ts";
import { registerConfigRoutes } from "./routes/config.ts";
import { registerLabelRoutes } from "./routes/labels.ts";
import { registerSettingsRoutes } from "./routes/settings.ts";
import { SecurityPolicy } from "./security.ts";
import { StaticFiles } from "./static.ts";
import "./embed.ts";

const HEALTHCHECK_TIMEOUT_MS = 4000;
const SHUTDOWN_HOOKS_CAP_MS = 5000;

async function healthcheck(): Promise<number> {
  const { port } = loadConfig();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/config`, {
      signal: AbortSignal.timeout(HEALTHCHECK_TIMEOUT_MS),
    });
    return res.status === 200 ? 0 : 1;
  } catch {
    return 1;
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const mainLog = log("server");
  const dbPath = join(config.dataRoot, DB_FILE_NAME);
  const db = openDatabase(dbPath);
  const stores = createStores(db);
  const auth = new AuthService(stores, config);
  const security = new SecurityPolicy({ allowedHosts: config.allowedHosts, frameAncestors: config.frameAncestors });
  const statics = new StaticFiles();
  const router = new Router({ auth, security, statics, log: log("http") });

  let adb: AdbHandle = { status: () => ({ ok: false, message: "adb not initialised" }), hasDevice: () => false };
  const isAttached = (serial: string): boolean => adb.hasDevice(serial);
  registerConfigRoutes(router, { config, auth, version: pkg.version, adbStatus: () => adb.status() });
  registerAuthRoutes(router, auth);
  registerSettingsRoutes(router, stores, isAttached);
  const labelListeners: Array<(serial: string) => void> = [];
  registerLabelRoutes(router, stores, isAttached, (serial) => {
    for (const listener of labelListeners) listener(serial);
  });

  const shutdownHooks: Array<() => void | Promise<void>> = [];
  const services: AppServices = {
    db,
    config,
    log,
    labels: () => stores.labels.all(),
    onLabelChange: (listener) => {
      labelListeners.push(listener);
    },
    scrcpyServerPath: async () => {
      if (config.scrcpyServerPath) {
        if (!(await Bun.file(config.scrcpyServerPath).exists()))
          throw new Error(`SCRCPY_SERVER_PATH not found: ${config.scrcpyServerPath}`);
        return config.scrcpyServerPath;
      }
      return scrcpyServerAsset;
    },
    onShutdown: (hook) => {
      shutdownHooks.push(hook);
    },
  };
  if (config.scrcpyServerPath) mainLog.warn(`using unverified scrcpy-server override: ${config.scrcpyServerPath}`);

  adb = await registerAdb(router, services);
  const adbStatus = adb.status();
  if (adbStatus.ok) mainLog.info(`adb ${adbStatus.version ?? ""} at ${adbStatus.path ?? "(server)"}`.trim());
  else mainLog.error(`adb unavailable: ${adbStatus.message ?? "unknown reason"}`);
  registerCallAudio(router, services);

  stores.sessions.deleteExpired(Date.now());
  const server = router.listen(config.port);
  mainLog.info(`webscrcpy ${pkg.version} listening on http://localhost:${server.port}/`);
  mainLog.info(`data root: ${config.dataRoot}${statics.usesEmbedded ? " (embedded assets)" : ""}`);
  mainLog.info(
    auth.mode() === "off"
      ? "auth: off (put an authenticating reverse proxy in front for remote access)"
      : `auth: password${auth.fromEnv ? " (AUTH_PASSWORD)" : ""}`,
  );

  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    mainLog.info(`${signal} received, shutting down`);
    // Stop accepting, but keep live sockets: the hooks need them open to release device-side state
    // (adb reverse rules, scrcpy-server, PTYs) and to send GOING_AWAY. Forcing the stop first
    // closes every socket with 1006 and leaves the hooks nothing to do.
    void server.stop();
    const hooks = Promise.allSettled(shutdownHooks.map((hook) => Promise.resolve().then(hook)));
    const cap = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), SHUTDOWN_HOOKS_CAP_MS));
    const outcome = await Promise.race([hooks, cap]);
    if (outcome === "timeout") mainLog.warn(`shutdown hooks still running after ${SHUTDOWN_HOOKS_CAP_MS} ms`);
    else for (const r of outcome) if (r.status === "rejected") mainLog.error("shutdown hook failed", r.reason);
    void server.stop(true);
    try {
      backupDatabase(db, dbPath, join(config.dataRoot, DB_BACKUP_FILE_NAME));
    } catch (err) {
      mainLog.error("database backup failed", err);
    }
    db.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
  // A long-lived server must not die because some library promise rejected unobserved (Bun's
  // default); log it and keep serving. A thrown exception leaves unknown state: log, exit, and let
  // the service manager restart us.
  process.on("unhandledRejection", (reason) => mainLog.error("unhandled promise rejection", reason));
  process.on("uncaughtException", (error) => {
    mainLog.error("uncaught exception", error);
    process.exit(1);
  });
}

if (process.argv.includes("--healthcheck")) {
  process.exit(await healthcheck());
}
await main();
