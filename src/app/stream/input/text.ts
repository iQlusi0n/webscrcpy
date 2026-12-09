/**
 * Text path for characters the keycode table cannot express (non-ASCII, layout-shifted symbols).
 * scrcpy-server turns INJECT_TEXT into key events and silently drops what the device's virtual
 * keyboard cannot produce, so those characters are pasted through the device clipboard instead,
 * one paste at a time (TextOutbox).
 */
import { INJECT_TEXT_MAX_LENGTH } from "@common/scrcpy.ts";
import { injectText, setClipboard } from "../control.ts";
import { CODE_TO_KEYCODE, US_LAYOUT_CHARS } from "./keycodes.ts";

export type SendControl = (bytes: Uint8Array) => void;

/**
 * The single printable character this keydown should be injected as text, or null when the
 * keycode path handles it (shortcuts with Ctrl/Alt/Meta, US-layout characters, non-printables).
 * AltGr (reported as Ctrl+Alt on Windows) is a layout shift, not a shortcut, so its characters are text.
 *
 * A keycode reproduces `e.key` only if the modifiers sent with it would: the device types the
 * US glyph for (code, shift, caps lock). When the browser reports a shifted character without
 * Shift (on-screen keyboards, key remappers, automation) or any other glyph, the character
 * itself is sent.
 */
export function textForKey(e: KeyboardEvent): string | null {
  const modifier = (name: string): boolean => typeof e.getModifierState === "function" && e.getModifierState(name);
  if (!modifier("AltGraph") && (e.ctrlKey || e.altKey || e.metaKey)) return null;
  const key = e.key;
  if ([...key].length !== 1) return null;
  if (key === " " || key === "\n" || key === "\t") return null;
  const chars = US_LAYOUT_CHARS[e.code];
  if (chars) {
    const isLetter = chars[0] !== chars[1] && chars[0].toUpperCase() === chars[1];
    const shifted = e.shiftKey !== (isLetter && modifier("CapsLock"));
    return (shifted ? chars[1] : chars[0]) === key ? null : key;
  }
  // codes the keycode map covers without a US glyph pair (numpad, …) keep the keycode path
  if (CODE_TO_KEYCODE[e.code] !== undefined) return null;
  return key;
}

/** Accented letters scrcpy-server 5.0 composes from a dead key (server control/KeyComposition.java). */
const COMPOSED_BY_SCRCPY =
  "ÀÈÌÒÙàèìòùǸǹẀẁỲỳ" +
  "ÁÉÍÓÚÝáéíóúýĆćĹĺŃńŔŕŚśŹźǴǵḈḉḰḱḾḿṔṕẂẃ" +
  "ÂÊÎÔÛâêîôûĈĉĜĝĤĥĴĵŜŝŴŵŶŷẐẑ" +
  "ÃÑÕãñõĨĩŨũẼẽỸỹ" +
  "ÄËÏÖÜäëïöüÿŸḦḧẄẅẌẍẗ";

/** Whether scrcpy-server can type `ch` as key events: printable ASCII or one of its compositions. */
export function isInjectable(ch: string): boolean {
  const codePoint = ch.codePointAt(0) ?? 0;
  return (codePoint >= 0x20 && codePoint <= 0x7e) || COMPOSED_BY_SCRCPY.includes(ch);
}

/** Typed pastes count from here, far above ClipboardSync's counter, so the two never share an ack. */
const PASTE_SEQUENCE_BASE = 1n << 32n;
/** A device that never acknowledges (stream replaced, Android 6) must not stall typing for good. */
const PASTE_ACK_TIMEOUT_MS = 1000;
/**
 * How long after its ack a paste still owns the device clipboard. The ack only says the clipboard
 * was set and the paste key queued; the focused app reads the clipboard later, and scrcpy has no
 * signal for that. Measured on a Pixel 8a with runs of six pastes: 0 ms after the ack garbled
 * every run, 60 ms none. 150 ms leaves room for slower devices; it is a margin, not a guarantee.
 */
const PASTE_SETTLE_MS = 150;
const REMEMBERED_PASTES = 8;

/** Runs `run` after `ms`; returns the cancel function. */
export type Schedule = (run: () => void, ms: number) => () => void;

/**
 * Everything the keyboard sends, in order.
 *
 * Text scrcpy-server can synthesise goes out as INJECT_TEXT (≤ 300 UTF-8 bytes per message). Text
 * with any character the server would drop (€, ß, Cyrillic, CJK, emoji) is pasted through
 * SET_CLIPBOARD instead, which replaces the device clipboard and needs Android 7+.
 *
 * The device applies a paste asynchronously: a second SET_CLIPBOARD that arrives before the first
 * paste was consumed replaces its text, and both pastes insert the second one. So one paste is in
 * flight at a time, until its ack plus a settle delay; what is typed meanwhile waits in order,
 * adjacent texts joined into a single paste. Typing in a non-Latin layout therefore reaches the
 * device in bursts of a few characters, about five times a second.
 */
export class TextOutbox {
  private sequence = PASTE_SEQUENCE_BASE;
  private inFlight: bigint | null = null;
  private acknowledged = false;
  private cancelTimer: (() => void) | null = null;
  /** messages (bytes) and paste texts (strings) waiting behind the paste in flight */
  private readonly waiting: (Uint8Array | string)[] = [];
  private readonly recentPastes: string[] = [];

  constructor(
    private readonly out: SendControl,
    private readonly schedule: Schedule = (run, ms) => {
      const timer = window.setTimeout(run, ms);
      return () => clearTimeout(timer);
    },
  ) {}

  /** A keycode or other keyboard message; it stays behind text that is still waiting. */
  send(bytes: Uint8Array): void {
    if (this.inFlight === null) this.out(bytes);
    else this.waiting.push(bytes);
  }

  /** Type `text` on the device. */
  type(text: string): void {
    const chars = [...text];
    if (!chars.every(isInjectable)) {
      this.paste(text);
      return;
    }
    const encoder = new TextEncoder();
    let chunk = "";
    let chunkBytes = 0;
    for (const ch of chars) {
      const bytes = encoder.encode(ch).length;
      if (chunkBytes + bytes > INJECT_TEXT_MAX_LENGTH) {
        this.send(injectText(chunk));
        chunk = "";
        chunkBytes = 0;
      }
      chunk += ch;
      chunkBytes += bytes;
    }
    if (chunk.length > 0) this.send(injectText(chunk));
  }

  /** ACK_CLIPBOARD from the device; true when it was for a typed paste. */
  onAck(sequence: bigint): boolean {
    if (sequence !== this.inFlight) return false;
    if (this.acknowledged) return true;
    this.acknowledged = true;
    this.cancelTimer?.();
    this.cancelTimer = this.schedule(() => this.release(), PASTE_SETTLE_MS);
    return true;
  }

  /**
   * Whether a CLIPBOARD message from the device only reports a paste made here. Such an echo must
   * not be copied to the host clipboard: typing "€" would replace whatever the user had copied.
   */
  isOwnPaste(text: string): boolean {
    const index = this.recentPastes.indexOf(text);
    if (index < 0) return false;
    this.recentPastes.splice(index, 1);
    return true;
  }

  /** Forget everything unsent (the stream ended). */
  reset(): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.inFlight = null;
    this.waiting.length = 0;
  }

  private paste(text: string): void {
    if (this.inFlight === null) {
      this.sendPaste(text);
      return;
    }
    const last = this.waiting.at(-1);
    if (typeof last === "string") this.waiting[this.waiting.length - 1] = last + text;
    else this.waiting.push(text);
  }

  private sendPaste(text: string): void {
    this.sequence++;
    this.inFlight = this.sequence;
    this.acknowledged = false;
    this.recentPastes.push(text);
    if (this.recentPastes.length > REMEMBERED_PASTES) this.recentPastes.shift();
    this.cancelTimer = this.schedule(() => this.release(), PASTE_ACK_TIMEOUT_MS);
    this.out(setClipboard(this.sequence, true, text));
  }

  /** The paste in flight is done (settled or overdue): send what waited, up to the next paste. */
  private release(): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.inFlight = null;
    while (this.waiting.length > 0) {
      const next = this.waiting.shift();
      if (typeof next === "string") {
        this.sendPaste(next);
        return;
      }
      if (next) this.out(next);
    }
  }
}

/** Elements whose own keystrokes must not be forwarded to the device. */
export function isTextEntry(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (el as HTMLElement).isContentEditable;
}
