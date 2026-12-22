import { describe, expect, test } from "bun:test";
import {
  parseDumpsysEncoders,
  parseScrcpyEncoderList,
  parseWmDensity,
  parseWmSize,
} from "../../src/server/adb/probe.ts";
import {
  isConnectedReply,
  isSleepWakeAction,
  parseCallStateOutput,
  parseScreenStateOutput,
} from "../../src/server/adb/routes.ts";
import { describeForUser } from "../../src/server/adb/service.ts";
import {
  classifyKind,
  type DeviceDetails,
  parseDeviceDetails,
  parseScreenState,
} from "../../src/server/adb/tracker.ts";

describe("wm parsers", () => {
  test("size and density, physical or override", () => {
    expect(parseWmSize("Physical size: 1080x2400\n")).toEqual({ width: 1080, height: 2400 });
    expect(parseWmSize("Physical size: 1080x2400\nOverride size: 720x1600")).toEqual({ width: 1080, height: 2400 });
    expect(parseWmSize("garbage")).toBeUndefined();
    expect(parseWmDensity("Physical density: 420")).toBe(420);
    expect(parseWmDensity("")).toBeUndefined();
  });
});

describe("parseCallStateOutput", () => {
  /** A line of `dumpsys telecom` as an Android 14 emulator prints it. */
  const telecom = (state: string): string =>
    `    [Call id=TC@6, state=${state}, tpac=ComponentInfo{com.android.phone/com.android.services.telephony.TelephonyConnectionService}, 1, UserHandle{0}, cmgr=…]`;

  test("in a call when a SIM slot is not idle and Telecom has a call the key would end", () => {
    expect(parseCallStateOutput(`    mCallState=0\n    mCallState=2\n${telecom("ACTIVE")}`)).toEqual({ inCall: true });
    expect(parseCallStateOutput(`mCallState=1\n${telecom("RINGING")}`)).toEqual({ inCall: true });
    expect(parseCallStateOutput(`mCallState=2\n${telecom("DIALING")}`)).toEqual({ inCall: true });
    expect(parseCallStateOutput(`mCallState=2\n${telecom("ON_HOLD")}`)).toEqual({ inCall: true });
    // just picked up: not yet ACTIVE for about a second
    expect(parseCallStateOutput(`mCallState=2\n${telecom("ANSWERED")}`)).toEqual({ inCall: true });
  });

  test("reads the line as a Pixel 8a on Android 17 prints it, with a field between id and state", () => {
    const line =
      "    [Call id=TC@21, tId=1391, state=ACTIVE, tpac=ComponentInfo{com.android.phone/com.android.services.telephony.TelephonyConnectionService}, 2, UserHandle{0}, cmgr=…]";
    expect(parseCallStateOutput(`    mCallState=0\n    mCallState=2\n${line}\n${line}\n`)).toEqual({ inCall: true });
    expect(
      parseCallStateOutput(`    mCallState=0\n    mCallState=2\n${line.replace("ACTIVE", "DISCONNECTED")}`),
    ).toEqual({
      inCall: false,
    });
  });

  test("ringing that Telecom does not have yet is no call: the key would end nothing", () => {
    expect(parseCallStateOutput("mCallState=1")).toEqual({ inCall: false });
  });

  test("a call that has ended but is still listed is no call", () => {
    expect(parseCallStateOutput(`mCallState=0\n${telecom("DISCONNECTED")}`)).toEqual({ inCall: false });
    expect(parseCallStateOutput(`mCallState=2\n${telecom("DISCONNECTING")}`)).toEqual({ inCall: false });
  });

  test("a call that is Telecom's alone, a VoIP app's, is no call to this check", () => {
    expect(parseCallStateOutput(`mCallState=0\nmCallState=0\n${telecom("ACTIVE")}`)).toEqual({ inCall: false });
  });

  test("anything it cannot read is no call: the hang-up key must not go out on a guess", () => {
    expect(parseCallStateOutput("")).toEqual({ inCall: false });
    expect(parseCallStateOutput("Can't find service: telephony.registry")).toEqual({ inCall: false });
    expect(parseCallStateOutput(`mCallState=20\n${telecom("ACTIVE")}`)).toEqual({ inCall: false });
  });
});

describe("isSleepWakeAction", () => {
  test("accepts only the two own keys, not prototype members", () => {
    expect(isSleepWakeAction("sleep")).toBe(true);
    expect(isSleepWakeAction("wake")).toBe(true);
    for (const bad of ["constructor", "__proto__", "toString", "", 1, undefined, null, {}]) {
      expect(isSleepWakeAction(bad)).toBe(false);
    }
  });
});

describe("adb replies in the user's words", () => {
  test("adb reports a successful connect as a message, which is not a failure", () => {
    expect(isConnectedReply("connected to 192.168.1.20:5555")).toBe(true);
    // an address without a port is listed under its full name: adb answers "already connected"
    expect(isConnectedReply("already connected to localhost:5555")).toBe(true);
    expect(isConnectedReply("failed to connect to '10.0.0.1:5555': Connection refused")).toBe(false);
    expect(isConnectedReply("cannot resolve host 'connected to x'")).toBe(false);
  });

  test("a lost device is described without the client library's wording", () => {
    for (const jargon of [
      "ExactReadable ended",
      "Socket ended without exit message",
      "This socket has been ended by the other party",
    ]) {
      expect(describeForUser(new Error(jargon))).toBe("the connection to the device was lost");
    }
    // the device's own reasons pass through untouched
    expect(describeForUser(new Error("Permission denied"))).toBe("Permission denied");
    expect(describeForUser("No such file or directory")).toBe("No such file or directory");
  });
});

describe("encoder list parsers", () => {
  test("dumpsys media.player buckets by codec substring", () => {
    const out = [
      'Encoder "c2.exynos.h264.encoder" supports',
      'Encoder "OMX.google.aac.encoder" supports',
      'Encoder "c2.android.opus.encoder" supports',
      'Encoder "c2.android.hevc.encoder" supports',
      'Encoder "c2.android.amrnb.encoder" supports',
      'Encoder "c2.android.opus.encoder" supports',
    ].join("\n");
    expect(parseDumpsysEncoders(out)).toEqual({
      video: ["c2.exynos.h264.encoder", "c2.android.hevc.encoder"],
      audio: ["OMX.google.aac.encoder", "c2.android.opus.encoder"],
    });
  });

  test("scrcpy list_encoders output", () => {
    const out = `[server] INFO: List of video encoders:
    --video-codec=h264 --video-encoder=OMX.qcom.video.encoder.avc (hw) [vendor]
    --video-codec=h265 --video-encoder=c2.qti.hevc.encoder
[server] INFO: List of audio encoders:
    --audio-codec=opus --audio-encoder=c2.android.opus.encoder (sw)`;
    expect(parseScrcpyEncoderList(out)).toEqual({
      video: ["OMX.qcom.video.encoder.avc", "c2.qti.hevc.encoder"],
      audio: ["c2.android.opus.encoder"],
    });
  });
});

describe("device details", () => {
  test("classifyKind", () => {
    expect(classifyKind("tv,default", "", "Physical size: 1920x1080", "Physical density: 320")).toBe("tv");
    expect(classifyKind("default", "true\n", "Physical size: 1920x1080", "Physical density: 320")).toBe("tv");
    expect(classifyKind("tablet", "false", "Physical size: 1600x2560", "Physical density: 320")).toBe("tablet");
    expect(classifyKind("nosdcard", "", "Physical size: 1080x2400", "Physical density: 420")).toBe("phone");
    expect(classifyKind("", "", "", "")).toBe("phone");
  });

  test("parseDeviceDetails splits the combined getprop output", () => {
    const out = [
      "Google",
      "::",
      "Pixel 8",
      "::",
      "14",
      "::",
      "34",
      "::",
      "nosdcard",
      "::",
      "false",
      "::",
      "Physical size: 1080x2400",
      "::",
      "Physical density: 420",
    ].join("\n");
    const details: DeviceDetails = {
      manufacturer: "Google",
      model: "Pixel 8",
      androidVersion: "14",
      sdk: 34,
      kind: "phone",
    };
    expect(parseDeviceDetails(out)).toEqual(details);
    expect(parseDeviceDetails(`${out}\n::\ne8:d5:2b:3d:ea:9a\n`)).toEqual({
      ...details,
      bluetoothAddress: "E8:D5:2B:3D:EA:9A",
    });
    // what a device without the setting answers
    expect(parseDeviceDetails(`${out}\n::\nnull\n`)).toEqual(details);
  });

  test("screen state parsers", () => {
    expect(parseScreenState("  mWakefulness=Awake")).toBe("awake");
    expect(parseScreenState("mWakefulness=Dozing")).toBe("asleep");
    expect(parseScreenState("")).toBe("unknown");
    expect(parseScreenStateOutput("mWakefulness=Awake\n isKeyguardShowing=true")).toEqual({
      awake: true,
      locked: true,
    });
    expect(parseScreenStateOutput("")).toEqual({ awake: true, locked: false });
    expect(parseScreenStateOutput("mWakefulness=Asleep")).toEqual({ awake: false, locked: false });
  });
});
