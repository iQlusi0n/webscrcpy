import { describe, expect, test } from "bun:test";
import { ControlMsg, INJECT_TEXT_MAX_LENGTH, KeyAction } from "@common/scrcpy.ts";
import { injectKeycode } from "../../src/app/stream/control.ts";
import { DROP_TARGET_DIR, dropTargetPath } from "../../src/app/stream/dropPush.ts";
import { dpadKeyForWheel } from "../../src/app/stream/input/dpad.ts";
import { AndroidKey, CODE_TO_KEYCODE } from "../../src/app/stream/input/keycodes.ts";
import { mirrorPoint } from "../../src/app/stream/input/pointerState.ts";
import { TextOutbox, textForKey } from "../../src/app/stream/input/text.ts";
import { mapToDevice, notchesToScroll, wheelToNotches } from "../../src/app/stream/input/touch.ts";
import {
  CODE_TO_HID_USAGE,
  DOM_BUTTON_TO_HID,
  KEYBOARD_DESCRIPTOR,
  keyboardReport,
  MOUSE_DESCRIPTOR,
  mouseReport,
} from "../../src/app/stream/input/uhid.ts";

describe("touch mapping", () => {
  const screen = { width: 1080, height: 1920 };

  test("maps inside a letterboxed element", () => {
    // 1080x1920 drawn inside 1000x1000 → scale 0.52083, drawn 562.5x1000, offset x 218.75
    const rect = { left: 0, top: 0, width: 1000, height: 1000 };
    expect(mapToDevice(218.75, 0, rect, screen)).toEqual({ x: 0, y: 0 });
    expect(mapToDevice(500, 500, rect, screen)).toEqual({ x: 540, y: 960 });
    expect(mapToDevice(100, 500, rect, screen)).toBeNull();
    expect(mapToDevice(781.25, 500, rect, screen)).toBeNull();
  });

  test("exact-fit element", () => {
    const rect = { left: 10, top: 20, width: 540, height: 960 };
    expect(mapToDevice(10, 20, rect, screen)).toEqual({ x: 0, y: 0 });
    expect(mapToDevice(549, 979, rect, screen)).toEqual({ x: 1078, y: 1918 });
    expect(mapToDevice(9, 20, rect, screen)).toBeNull();
  });

  test("one wheel notch is one Android notch, whatever unit the browser reports it in", () => {
    expect(wheelToNotches(0, 100)).toEqual({ h: 0, v: -1 }); // Chrome: pixels; wheel-down scrolls negative
    expect(wheelToNotches(0, 3, 1)).toEqual({ h: 0, v: -1 }); // Firefox: 3 lines
    expect(wheelToNotches(-50, 0)).toEqual({ h: -0.5, v: 0 }); // trackpads: fractions
    // scrcpy's wire value is notches / 16; one notch used to go out as 12 of them
    expect(notchesToScroll(1)).toBe(1 / 16);
    expect(notchesToScroll(-40)).toBe(-1);
  });

  test("mirrorPoint reflects through the anchor", () => {
    expect(mirrorPoint({ x: 100, y: 100 }, { x: 540, y: 960 })).toEqual({ x: 980, y: 1820 });
    expect(mirrorPoint({ x: 1000, y: 0 }, { x: 100, y: 100 })).toEqual({ x: 0, y: 200 });
  });
});

describe("dpad wheel", () => {
  test("vertical and shifted horizontal", () => {
    expect(dpadKeyForWheel(0, 100, false)).toBe(AndroidKey.DPAD_DOWN);
    expect(dpadKeyForWheel(0, -100, false)).toBe(AndroidKey.DPAD_UP);
    expect(dpadKeyForWheel(0, 100, true)).toBe(AndroidKey.DPAD_RIGHT);
    expect(dpadKeyForWheel(0, -100, true)).toBe(AndroidKey.DPAD_LEFT);
    expect(dpadKeyForWheel(0, 0, false)).toBeNull();
  });
});

describe("text vs keycode path", () => {
  const ev = (code: string, key: string, mods: Partial<KeyboardEvent> = {}): KeyboardEvent =>
    ({ code, key, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, ...mods }) as KeyboardEvent;

  test("US-layout characters stay on the keycode path", () => {
    expect(textForKey(ev("KeyA", "a"))).toBeNull();
    expect(textForKey(ev("Digit1", "!", { shiftKey: true }))).toBeNull();
    expect(textForKey(ev("Enter", "Enter"))).toBeNull();
  });
  test("layout-dependent and non-ASCII characters become text", () => {
    expect(textForKey(ev("KeyQ", "a"))).toBe("a"); // AZERTY
    expect(textForKey(ev("Digit2", "é"))).toBe("é");
    expect(textForKey(ev("BracketLeft", "ü"))).toBe("ü");
  });
  test("a shifted glyph that arrives without Shift is text, since the keycode alone would type the base glyph", () => {
    expect(textForKey(ev("KeyH", "H"))).toBe("H"); // on-screen keyboard, remapper, automation
    expect(textForKey(ev("Digit1", "!"))).toBe("!");
    expect(textForKey(ev("KeyH", "h", { shiftKey: true }))).toBe("h");
    expect(textForKey(ev("KeyH", "H", { shiftKey: true }))).toBeNull();
  });
  test("caps lock shifts letters only", () => {
    const caps = { getModifierState: (m: string) => m === "CapsLock" };
    expect(textForKey(ev("KeyH", "H", caps))).toBeNull();
    expect(textForKey(ev("KeyH", "h", { ...caps, shiftKey: true }))).toBeNull();
    expect(textForKey(ev("Digit1", "1", caps))).toBeNull();
  });
  test("shortcuts never become text", () => {
    expect(textForKey(ev("KeyQ", "a", { ctrlKey: true }))).toBeNull();
  });
  test("AltGr characters (Ctrl+Alt on Windows) become text", () => {
    const altGr = { ctrlKey: true, altKey: true, getModifierState: (m: string) => m === "AltGraph" };
    expect(textForKey(ev("KeyQ", "@", altGr))).toBe("@");
    expect(textForKey(ev("KeyE", "€", altGr))).toBe("€");
  });

  const decoder = new TextDecoder();
  const ENTER = CODE_TO_KEYCODE.Enter ?? 0;
  // INJECT_TEXT: type, u32 length, text. SET_CLIPBOARD: type, u64 sequence, paste flag, u32 length, text.
  const describeMessage = (m: Uint8Array): string => {
    if (m[0] === ControlMsg.INJECT_TEXT) return `text:${decoder.decode(m.subarray(5))}`;
    if (m[0] === ControlMsg.SET_CLIPBOARD) return `paste${m[9]}:${decoder.decode(m.subarray(14))}`;
    return `key:${m[1]}:${new DataView(m.buffer, m.byteOffset).getUint32(2)}`;
  };
  const sequenceOf = (m: Uint8Array | undefined): bigint =>
    m ? new DataView(m.buffer, m.byteOffset).getBigUint64(1) : -1n;
  /**
   * An outbox on a manual clock: `sent` is what reached the wire, `timers` every delay the outbox
   * asked for (run one by calling it), `settle(i)` acknowledges message `i` and lets it settle.
   */
  const outbox = (): {
    box: TextOutbox;
    sent: Uint8Array[];
    timers: { run: () => void; ms: number }[];
    wire: () => string[];
    settle: (index: number) => boolean;
  } => {
    const sent: Uint8Array[] = [];
    const timers: { run: () => void; ms: number }[] = [];
    const box = new TextOutbox(
      (bytes) => sent.push(bytes),
      (run, ms) => {
        timers.push({ run, ms });
        return () => undefined;
      },
    );
    const settle = (index: number): boolean => {
      const taken = box.onAck(sequenceOf(sent[index]));
      timers.at(-1)?.run();
      return taken;
    };
    return { box, sent, timers, wire: () => sent.map(describeMessage), settle };
  };

  test("text scrcpy can synthesise is injected; anything else is pasted whole", () => {
    const a = outbox();
    a.box.type("aéñ");
    expect(a.wire()).toEqual(["text:aéñ"]);
    const b = outbox();
    b.box.type("aé€日本ñ😀z");
    expect(b.wire()).toEqual(["paste1:aé€日本ñ😀z"]);
  });

  test("injected text stays within the 300-byte limit per message", () => {
    const { box, sent } = outbox();
    box.type("é".repeat(400));
    expect(sent.every((m) => m[0] === ControlMsg.INJECT_TEXT && m.length - 5 <= INJECT_TEXT_MAX_LENGTH)).toBe(true);
    expect(sent.reduce((total, m) => total + (m.length - 5), 0)).toBe(800);
  });

  test("a second paste waits until the first is acknowledged and settled (sooner, the device inserts the second text twice)", () => {
    const { box, sent, timers, wire, settle } = outbox();
    box.type("п");
    box.type("р");
    box.type("и");
    box.send(injectKeycode(KeyAction.DOWN, ENTER, 0, 0));
    box.type("в");
    expect(wire()).toEqual(["paste1:п"]);
    // the ack alone is not enough: the app has not read the clipboard yet
    expect(box.onAck(sequenceOf(sent[0]))).toBe(true);
    expect(wire()).toEqual(["paste1:п"]);
    timers.at(-1)?.run();
    // what was typed meanwhile goes out joined, and Enter stays between the texts it was typed between
    expect(wire()).toEqual(["paste1:п", "paste1:ри"]);
    settle(1);
    expect(wire()).toEqual(["paste1:п", "paste1:ри", `key:${KeyAction.DOWN}:${ENTER}`, "paste1:в"]);
    settle(3);
    box.send(injectKeycode(KeyAction.UP, ENTER, 0, 0));
    expect(wire()).toHaveLength(5); // idle again: sent straight through
  });

  test("an ack for something else does not release the queue", () => {
    const { box, timers, wire } = outbox();
    box.type("€");
    box.type("ß");
    expect(box.onAck(1n)).toBe(false); // the toolbar's own clipboard push
    expect(timers).toHaveLength(1); // only the ack timeout of "€": no settle delay was started
    expect(wire()).toEqual(["paste1:€"]);
  });

  test("an overdue ack releases the queue, so a device that never acknowledges cannot stall typing", () => {
    const { box, timers, wire } = outbox();
    box.type("€");
    box.type("ß");
    timers[0]?.run(); // the ack timeout of "€"
    expect(wire()).toEqual(["paste1:€", "paste1:ß"]);
  });

  test("the device's echo of a typed paste is recognised once; other clipboard text is not", () => {
    const { box } = outbox();
    box.type("€");
    expect(box.isOwnPaste("copied on the phone")).toBe(false);
    expect(box.isOwnPaste("€")).toBe(true);
    expect(box.isOwnPaste("€")).toBe(false); // a later, genuine copy of the same text
  });
});

describe("UHID reports", () => {
  test("descriptors have the boot-protocol sizes", () => {
    expect(KEYBOARD_DESCRIPTOR.length).toBe(63);
    expect(MOUSE_DESCRIPTOR[0]).toBe(0x05);
    expect(MOUSE_DESCRIPTOR[MOUSE_DESCRIPTOR.length - 1]).toBe(0xc0);
  });
  test("keyboard report is 8 bytes, 6KRO", () => {
    expect(Array.from(keyboardReport(0x02, [4, 5, 6, 7, 8, 9, 10]))).toEqual([2, 0, 4, 5, 6, 7, 8, 9]);
  });
  test("mouse report clamps deltas to int8", () => {
    expect(Array.from(mouseReport(1, 300, -300, -1))).toEqual([1, 127, 0x81, 0xff]);
  });
  test("DOM buttons map to HID bits: left, right, middle, back, forward", () => {
    expect([0, 1, 2, 3, 4].map((b) => DOM_BUTTON_TO_HID[b])).toEqual([0x01, 0x04, 0x02, 0x08, 0x10]);
  });
  test("keyboard descriptor's usage range covers every mapped usage", () => {
    // key array: Logical Maximum at [52..53], Usage Maximum at [58..59]
    const logicalMax = KEYBOARD_DESCRIPTOR[53] ?? 0;
    const usageMax = KEYBOARD_DESCRIPTOR[59] ?? 0;
    const highest = Math.max(...Object.values(CODE_TO_HID_USAGE));
    expect(highest).toBeGreaterThan(0x65);
    expect(logicalMax).toBeGreaterThanOrEqual(highest);
    expect(usageMax).toBeGreaterThanOrEqual(highest);
  });
});

describe("drop push target path", () => {
  test("uses the basename under the Download directory", () => {
    expect(dropTargetPath("photo.jpg")).toBe(`${DROP_TARGET_DIR}/photo.jpg`);
    expect(dropTargetPath("../../etc/passwd")).toBe(`${DROP_TARGET_DIR}/passwd`);
    expect(dropTargetPath("C:\\Users\\x\\a.txt")).toBe(`${DROP_TARGET_DIR}/a.txt`);
    expect(dropTargetPath("..")).toBe(`${DROP_TARGET_DIR}/dropped-file`);
    expect(dropTargetPath("")).toBe(`${DROP_TARGET_DIR}/dropped-file`);
  });
});
