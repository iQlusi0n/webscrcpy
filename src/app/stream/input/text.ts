/**
 * Text path for characters the keycode table cannot express (non-ASCII, layout-shifted symbols).
 * scrcpy-server turns INJECT_TEXT into key events and silently drops what the device's virtual
 * keyboard cannot produce, so those characters are pasted through the device clipboard instead.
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

/**
 * Type `text` on the device. Text scrcpy-server can synthesise goes out as INJECT_TEXT (≤ 300
 * UTF-8 bytes per message). If any character is one the server would drop with only a log line
 * (€, CJK, emoji), the whole text is pasted through a single SET_CLIPBOARD instead: the server
 * injects the paste key asynchronously, so two pastes in a row, or a paste mixed with injected
 * text, race each other and arrive garbled. Pasting replaces the device clipboard, like any paste
 * from the host, and needs Android 7+.
 */
export function typeText(send: SendControl, text: string): void {
  const chars = [...text];
  if (!chars.every(isInjectable)) {
    send(setClipboard(0n, true, text));
    return;
  }
  const encoder = new TextEncoder();
  let chunk = "";
  let chunkBytes = 0;
  for (const ch of chars) {
    const bytes = encoder.encode(ch).length;
    if (chunkBytes + bytes > INJECT_TEXT_MAX_LENGTH) {
      send(injectText(chunk));
      chunk = "";
      chunkBytes = 0;
    }
    chunk += ch;
    chunkBytes += bytes;
  }
  if (chunk.length > 0) send(injectText(chunk));
}

/** Elements whose own keystrokes must not be forwarded to the device. */
export function isTextEntry(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (el as HTMLElement).isContentEditable;
}
