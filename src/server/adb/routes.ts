/** HTTP routes under /api/devices that need the adb daemon (api.ts shapes). */
import type {
  CallStateResponse,
  ConnectRequest,
  DeleteFilesRequest,
  DeleteFilesResponse,
  OkResponse,
  ScreenStateResponse,
  SleepWakeRequest,
} from "@common/api.ts";
import { isConnectAddress, isDeletablePath, isSerial } from "@common/validate.ts";
import type { Adb } from "@yume-chan/adb";
import { type AppRouter, type AppServices, HttpError, type RequestContext } from "../app.ts";
import { type AdbService, describe } from "./service.ts";

export const SCREEN_STATE_COMMAND =
  "dumpsys power 2>/dev/null | grep -m1 mWakefulness; dumpsys window 2>/dev/null | grep -m1 -i isKeyguardShowing";
/**
 * One line for each SIM slot, then Telecom's calls. Telecom last: it is the one the hang-up key
 * is handed to, so its answer should be the freshest.
 */
export const CALL_STATE_COMMAND =
  "dumpsys telephony.registry 2>/dev/null | grep mCallState=; dumpsys telecom 2>/dev/null | grep -F '[Call id='";
/**
 * The states of a call that Telecom ends or rejects on ENDCALL (TelecomServiceImpl.endCallInternal),
 * and ANSWERED, where a call stays for about a second after it was picked up: the key ends it
 * there too (tried on Android 14). What stands between the id and the state differs by version:
 * nothing on Android 14, a `tId=` on Android 17.
 */
const ENDABLE_CALL = /\[Call id=[^\n]*?, state=(?:RINGING|SIMULATED_RINGING|ANSWERED|DIALING|PULLING|ACTIVE|ON_HOLD)\b/;
const MAX_DELETE_PATHS = 1000;
const SLEEP_WAKE_SETTLE_MS = 500;
const CONNECT_TIMEOUT_MS = 12_000;
const KEYEVENT: Record<SleepWakeRequest["action"], string> = { sleep: "223", wake: "224" };

/** Defaults to awake/unlocked when a field is missing: absence must not read as a locked screen. */
export function parseScreenStateOutput(output: string): ScreenStateResponse {
  const awake = /mWakefulness=(\w+)/i.exec(output);
  const keyguard = /isKeyguardShowing=(true|false)/i.exec(output);
  return {
    awake: awake ? awake[1]?.toLowerCase() === "awake" : true,
    locked: keyguard ? keyguard[1]?.toLowerCase() === "true" : false,
  };
}

/**
 * In a call when a SIM slot is not idle (TelephonyManager's states: 0 idle, 1 ringing, 2 off the
 * hook) and Telecom lists a call it would end. Both, because each alone is wrong at times: a
 * call rings in the telephony registry a moment before Telecom has it, and ENDCALL in that moment
 * ends nothing; a call that is Telecom's alone is a VoIP app's, where nobody has seen what the key
 * does. Anything unreadable is no call: the key this guards must not be sent on a guess.
 */
export function parseCallStateOutput(output: string): CallStateResponse {
  return { inCall: /mCallState=[12]\b/.test(output) && ENDABLE_CALL.test(output) };
}

/** Own-property check: "constructor" / "__proto__" must not read through the prototype chain. */
export function isSleepWakeAction(value: unknown): value is SleepWakeRequest["action"] {
  return typeof value === "string" && Object.hasOwn(KEYEVENT, value);
}

/**
 * adb's answer to `connect` when the device is reachable. It names the address with the port it
 * filled in ("connected to host:5555" for "host") and answers a repeat with "already connected":
 * the client library treats both as errors, but for the user the device is connected.
 */
export function isConnectedReply(message: string): boolean {
  return /^(already )?connected to /.test(message);
}

export function registerRoutes(router: AppRouter, service: AdbService, services: AppServices): void {
  const log = services.log("devices");

  /**
   * `adb connect`, bounded: adb itself waits for the TCP connect to time out (over two minutes
   * for an address that drops packets). A failed attempt can leave an "offline" entry in adb's
   * device list, so the address is disconnected again.
   */
  const connect = async (address: string): Promise<OkResponse> => {
    const attempt = service.client.wireless.connect(address).then(
      () => undefined,
      (error: unknown) => describe(error),
    );
    const timer = Promise.withResolvers<string>();
    const timeout = setTimeout(
      () => timer.resolve(`no answer from ${address} after ${CONNECT_TIMEOUT_MS / 1000} s`),
      CONNECT_TIMEOUT_MS,
    );
    const failure = await Promise.race([attempt, timer.promise]);
    clearTimeout(timeout);
    if (failure === undefined || isConnectedReply(failure)) return { ok: true };
    log.warn(`connect ${address} failed: ${failure}`);
    // once adb itself has given up (a timed-out attempt may still succeed later: then keep it)
    void attempt
      .then((late) =>
        late === undefined || isConnectedReply(late) ? undefined : service.client.wireless.disconnect(address),
      )
      .catch(() => undefined);
    return { ok: false, message: failure };
  };

  router.route("POST", "/api/devices/connect", "auth", async (ctx: RequestContext): Promise<Response> => {
    const { address } = (await ctx.json<Partial<ConnectRequest> | undefined>()) ?? {};
    if (!isConnectAddress(address)) throw new HttpError(400, "invalid address");
    return Response.json(await connect(address));
  });
  router.route("POST", "/api/devices/disconnect", "auth", async (ctx: RequestContext): Promise<Response> => {
    const { address } = (await ctx.json<Partial<ConnectRequest> | undefined>()) ?? {};
    if (!isConnectAddress(address)) throw new HttpError(400, "invalid address");
    let body: OkResponse = { ok: true };
    try {
      await service.client.wireless.disconnect(address);
    } catch (error) {
      log.warn(`disconnect ${address} failed: ${describe(error)}`);
      body = { ok: false, message: describe(error) };
    }
    return Response.json(body);
  });

  const readScreenState = async (serial: string): Promise<ScreenStateResponse> =>
    parseScreenStateOutput(await service.shellText(serial, SCREEN_STATE_COMMAND));

  router.route("GET", "/api/devices/screen-state", "auth", async (ctx) => {
    const serial = ctx.url.searchParams.get("serial");
    if (!isSerial(serial)) throw new HttpError(400, "invalid serial");
    try {
      return Response.json(await readScreenState(serial));
    } catch (error) {
      throw new HttpError(502, describe(error));
    }
  });

  router.route("GET", "/api/devices/call-state", "auth", async (ctx) => {
    const serial = ctx.url.searchParams.get("serial");
    if (!isSerial(serial)) throw new HttpError(400, "invalid serial");
    try {
      return Response.json(parseCallStateOutput(await service.shellText(serial, CALL_STATE_COMMAND)));
    } catch (error) {
      throw new HttpError(502, describe(error));
    }
  });

  router.route("POST", "/api/devices/sleep-wake", "auth", async (ctx) => {
    const { serial, action } = (await ctx.json<Partial<SleepWakeRequest> | undefined>()) ?? {};
    if (!isSerial(serial)) throw new HttpError(400, "invalid serial");
    if (!isSleepWakeAction(action)) throw new HttpError(400, "invalid action");
    const keycode = KEYEVENT[action];
    try {
      const adb = await service.getAdb(serial);
      await adb.subprocess.noneProtocol.spawnWaitText(["input", "keyevent", keycode]);
      await Bun.sleep(SLEEP_WAKE_SETTLE_MS);
      const state = await readScreenState(serial);
      return Response.json({ awake: state.awake });
    } catch (error) {
      throw new HttpError(502, describe(error));
    }
  });

  router.route("POST", "/api/devices/files/delete", "auth", async (ctx) => {
    const { serial, paths } = (await ctx.json<Partial<DeleteFilesRequest> | undefined>()) ?? {};
    if (!isSerial(serial)) throw new HttpError(400, "invalid serial");
    if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_DELETE_PATHS)
      throw new HttpError(400, "paths must hold 1–1000 entries");
    if (!paths.every(isDeletablePath)) throw new HttpError(400, "path refused");
    let adb: Adb;
    try {
      adb = await service.getAdb(serial);
    } catch (error) {
      throw new HttpError(502, describe(error));
    }
    const errors: { path: string; error: string }[] = [];
    for (const path of paths) {
      try {
        const output = (await adb.rm(path, { recursive: true, force: true })).trim();
        if (output) errors.push({ path, error: output });
      } catch (error) {
        errors.push({ path, error: describe(error) });
      }
    }
    if (errors.length === 0) {
      const body: DeleteFilesResponse = { ok: true };
      return Response.json(body);
    }
    log.warn(`${serial}: ${errors.length}/${paths.length} deletions failed`);
    const body: DeleteFilesResponse = { ok: false, errors };
    return Response.json(body, { status: 207 });
  });
}
