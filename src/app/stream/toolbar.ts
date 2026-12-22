/**
 * Vertical toolbar: device keys (keycode down on pointerdown, up on pointerup), screenshot,
 * toggles (aria-pressed) and one-shot actions. Inline SVG icons, no dependencies.
 */
import type { CallAudioView } from "./callAudio.ts";
import { AndroidKey } from "./input/keycodes.ts";

export type ToggleName = "keyboard" | "uhid" | "stats" | "dpad";

export interface ToolbarCallbacks {
  key(keycode: number, down: boolean): void;
  screenshot(): void;
  refresh(): void;
  clipboardGet(): void;
  clipboardSet(): void;
  rotate(): void;
  expandNotifications(): void;
  toggle(name: ToggleName, enabled: boolean): void;
  /** Asked for, not done: the buttons follow `setCallAudio`, since switching on can fail or take a prompt. */
  callAudio(on: boolean): void;
  callMute(muted: boolean): void;
  /** take the call's microphone from the browser that holds it */
  callTake(): void;
  /** Hang up, or reject what is ringing. Resolves to whether the key went to the phone: it is not sent when the phone has no call. */
  callEnd(): Promise<boolean>;
  /** show or hide the choice of microphone and speaker */
  callDevices(open: boolean): void;
}

export type ToolbarToggles = Record<ToggleName, boolean>;

/** A telephone handset, earpiece up; lying face down it is the sign for hanging up. */
const HANDSET = "M5 3h3l2 5-2.5 1.5a11 11 0 0 0 5 5L14 12l5 2v3a2 2 0 0 1-2 2A14 14 0 0 1 3 5a2 2 0 0 1 2-2z";

const ICONS: Record<string, string> = {
  power: '<path d="M12 3v9"/><path d="M6.3 6.3a8 8 0 1 0 11.4 0"/>',
  volumeUp: '<path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M16 9a4 4 0 0 1 0 6"/><path d="M18.5 6.5a8 8 0 0 1 0 11"/>',
  volumeDown: '<path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M16 9a4 4 0 0 1 0 6"/>',
  back: '<path d="M15 5l-7 7 7 7"/>',
  home: '<path d="M3 11l9-8 9 8"/><path d="M5 10v10h14V10"/>',
  overview: '<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="8" y="8" width="8" height="8" rx="1"/>',
  screenshot:
    '<rect x="3" y="7" width="18" height="13" rx="2"/><circle cx="12" cy="13.5" r="3.5"/><path d="M8 7l1.5-3h5L16 7"/>',
  keyboard:
    '<rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M8 14h8"/>',
  uhid: '<rect x="8" y="2" width="8" height="20" rx="4"/><path d="M12 2v6M8 8h8"/>',
  stats: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  dpad: '<path d="M9 3h6v6h6v6h-6v6H9v-6H3V9h6z"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.3-5.7"/><path d="M20 3v5h-5"/>',
  clipboardGet:
    '<rect x="6" y="4" width="12" height="17" rx="2"/><path d="M9 4V2h6v2"/><path d="M12 9v8M9 14l3 3 3-3"/>',
  clipboardSet:
    '<rect x="6" y="4" width="12" height="17" rx="2"/><path d="M9 4V2h6v2"/><path d="M12 17V9M9 12l3-3 3 3"/>',
  rotate:
    '<rect x="4" y="4" width="10" height="16" rx="2"/><path d="M17 8a4 4 0 0 1 4 4v4"/><path d="M19 14l2 2 2-2"/>',
  notifications: '<path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4z"/><path d="M10 21h4"/>',
  callAudio:
    '<path d="M4 15v-3a8 8 0 0 1 16 0v3"/><rect x="2" y="14" width="5" height="6" rx="1.5"/><rect x="17" y="14" width="5" height="6" rx="1.5"/><path d="M19.5 20c0 1.2-2 2-5.5 2"/>',
  callMute:
    '<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 11a7 7 0 0 0 14 0"/><path d="M12 18v4"/><path d="M3 3l18 18"/>',
  callTake:
    '<rect x="7" y="2" width="6" height="12" rx="3"/><path d="M3 11a7 7 0 0 0 14 0"/><path d="M10 18v4"/><path d="M20 10V3"/><path d="M17 6l3-3 3 3"/>',
  callDevices:
    '<path d="M4 6h8M16 6h4M4 12h2M10 12h10M4 18h10M18 18h2"/><circle cx="14" cy="6" r="2"/><circle cx="8" cy="12" r="2"/><circle cx="16" cy="18" r="2"/>',
  callAnswer: `<path d="${HANDSET}"/>`,
  callEnd: `<path transform="rotate(135 12 12)" d="${HANDSET}"/>`,
};

function icon(name: string): string {
  return `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] ?? ""}</svg>`;
}

/** Lines (columns beside a portrait picture, rows above a landscape one) the toolbar may use. */
const LINE_OPTIONS: readonly number[] = [1, 2, 4];

const CALL_AUDIO_TITLE = "Call audio: use this computer's microphone and speakers for the phone's calls";
const CALL_MUTE_TITLE = "Mute your microphone in the call";
const CALL_TAKE_TITLE = "Take the microphone: another browser is the one talking in this call";
const CALL_DEVICES_TITLE = "Choose the microphone and the speaker for calls";
const CALL_ANSWER_TITLE = "Answer the call that is ringing";
const CALL_END_TITLE = "Hang up, or reject the call that is ringing";
/**
 * After the key was sent, hang up stays disabled until the call's audio is gone, and at the
 * longest this long (no audio was up: the call was ringing, or is not this link's).
 */
const HANG_UP_SETTLE_MS = 6000;

export type ToolbarOrientation = "vertical" | "horizontal";

export class Toolbar {
  readonly element: HTMLElement;
  private readonly toggles: Record<ToggleName, HTMLButtonElement>;
  private readonly callGroup: HTMLElement;
  private readonly callButton: HTMLButtonElement;
  private readonly muteButton: HTMLButtonElement;
  private readonly takeButton: HTMLButtonElement;
  private readonly devicesButton: HTMLButtonElement;
  private readonly endButton: HTMLButtonElement;
  private readonly resizeObserver: ResizeObserver;
  private reflowFrame = 0;
  private levelFrame = 0;
  private level = 0;
  /** a call's audio is up, as the last `setCallAudio` said */
  private callUp = false;
  /** from a press of hang up until it has taken effect, or turned out to have none */
  private hangingUp = false;
  /** runs once the key has been sent */
  private hangUpTimer: number | undefined;

  constructor(
    initial: ToolbarToggles,
    private readonly cb: ToolbarCallbacks,
  ) {
    this.element = document.createElement("div");
    this.element.className = "stream-toolbar";
    this.element.setAttribute("role", "toolbar");
    this.element.setAttribute("aria-orientation", "vertical");
    // Reflow outside the observer's delivery: changing the observed size inside it raises a
    // "ResizeObserver loop" error event on the page.
    this.resizeObserver = new ResizeObserver(() => {
      if (!this.reflowFrame) this.reflowFrame = requestAnimationFrame(() => this.reflow());
    });
    this.resizeObserver.observe(this.element);

    const keys = this.group();
    keys.append(
      this.keyButton("Power", "power", AndroidKey.POWER),
      this.keyButton("Volume up", "volumeUp", AndroidKey.VOLUME_UP),
      this.keyButton("Volume down", "volumeDown", AndroidKey.VOLUME_DOWN),
      this.keyButton("Back", "back", AndroidKey.BACK),
      this.keyButton("Home", "home", AndroidKey.HOME),
      this.keyButton("Overview", "overview", AndroidKey.APP_SWITCH),
    );

    const actions = this.group();
    actions.append(
      this.actionButton("Screenshot", "screenshot", () => cb.screenshot()),
      this.actionButton("Rotate device", "rotate", () => cb.rotate()),
      this.actionButton("Expand notifications", "notifications", () => cb.expandNotifications()),
      this.actionButton("Copy device clipboard to browser", "clipboardGet", () => cb.clipboardGet()),
      this.actionButton("Send browser clipboard to device", "clipboardSet", () => cb.clipboardSet()),
      this.actionButton("Refresh stream", "refresh", () => cb.refresh()),
    );

    const toggles = this.group();
    this.toggles = {
      keyboard: this.toggleButton("Capture keyboard", "keyboard", "keyboard", initial.keyboard),
      uhid: this.toggleButton("UHID keyboard and mouse", "uhid", "uhid", initial.uhid),
      dpad: this.toggleButton("D-pad mode (off: touch)", "dpad", "dpad", initial.dpad),
      stats: this.toggleButton("Show stats", "stats", "stats", initial.stats),
    };
    toggles.append(this.toggles.keyboard, this.toggles.uhid, this.toggles.dpad, this.toggles.stats);

    // shown only where the host can carry the device's calls (setCallAudio)
    this.callGroup = this.group();
    this.callGroup.hidden = true;
    this.callButton = this.actionButton(CALL_AUDIO_TITLE, "callAudio", () =>
      cb.callAudio(this.callButton.getAttribute("aria-pressed") !== "true"),
    );
    this.muteButton = this.actionButton(CALL_MUTE_TITLE, "callMute", () =>
      cb.callMute(this.muteButton.getAttribute("aria-pressed") !== "true"),
    );
    this.muteButton.classList.add("stream-toolbar-meter");
    this.takeButton = this.actionButton(CALL_TAKE_TITLE, "callTake", () => cb.callTake());
    this.devicesButton = this.actionButton(CALL_DEVICES_TITLE, "callDevices", () =>
      cb.callDevices(this.devicesButton.getAttribute("aria-pressed") !== "true"),
    );
    // The phone's own call keys. A phone with no call takes the hang-up key for "sleep": that one is asked for (callEnd), not sent from here.
    const answerButton = this.actionButton(CALL_ANSWER_TITLE, "callAnswer", () => this.tapKey(AndroidKey.CALL));
    answerButton.classList.add("stream-toolbar-answer");
    this.endButton = this.actionButton(CALL_END_TITLE, "callEnd", () => this.hangUp());
    this.endButton.classList.add("stream-toolbar-end");
    for (const toggle of [this.callButton, this.muteButton, this.devicesButton])
      toggle.setAttribute("aria-pressed", "false");
    for (const later of [this.muteButton, this.takeButton, this.devicesButton]) later.hidden = true;
    this.callGroup.append(
      answerButton,
      this.endButton,
      this.callButton,
      this.muteButton,
      this.takeButton,
      this.devicesButton,
    );
  }

  setCallAudio(view: CallAudioView): void {
    const shown = [this.callGroup, this.muteButton, this.takeButton, this.devicesButton].map((e) => e.hidden);
    this.callGroup.hidden = !view.offered;
    // the audio of the call that was hung up is gone: the next press is about another call
    if (this.hangUpTimer !== undefined && this.callUp && !view.call) this.releaseHangUp();
    this.callUp = view.call;
    this.callButton.setAttribute("aria-pressed", view.on ? "true" : "false");
    this.callButton.classList.toggle("stream-toolbar-live", view.live);
    // a call is up and its audio is going nowhere: the button to press
    this.callButton.classList.toggle("stream-toolbar-waiting", view.call && !view.on);
    this.callButton.title = view.note ? `${CALL_AUDIO_TITLE} (${view.note})` : CALL_AUDIO_TITLE;
    this.muteButton.hidden = !view.on || view.taken;
    this.muteButton.setAttribute("aria-pressed", view.muted ? "true" : "false");
    this.takeButton.hidden = !view.taken;
    // not before the microphone is open: until then there is nothing to exchange, and the browser names no devices
    this.devicesButton.hidden = !view.ready;
    const layoutChanged = [this.callGroup, this.muteButton, this.takeButton, this.devicesButton].some(
      (element, index) => element.hidden !== shown[index],
    );
    if (layoutChanged) this.reflow();
  }

  /** Whether the choice of devices is showing, which is the host's to say. */
  setCallDevicesOpen(open: boolean): void {
    this.devicesButton.setAttribute("aria-pressed", open ? "true" : "false");
  }

  /** The open microphone's level, 0 to 1, drawn on the mute button; called far more often than a frame is painted. */
  setCallLevel(level: number): void {
    this.level = level;
    if (this.levelFrame) return;
    this.levelFrame = requestAnimationFrame(() => {
      this.levelFrame = 0;
      this.muteButton.style.setProperty("--call-level", this.level.toFixed(2));
    });
  }

  /** Beside a portrait picture (vertical) or along the top of a landscape one (horizontal). */
  setOrientation(orientation: ToolbarOrientation): void {
    this.element.setAttribute("aria-orientation", orientation);
    this.reflow();
  }

  destroy(): void {
    this.resizeObserver.disconnect();
    cancelAnimationFrame(this.reflowFrame);
    cancelAnimationFrame(this.levelFrame);
    clearTimeout(this.hangUpTimer);
  }

  /**
   * One press at a time, and one key per call: while the phone is being asked, and after the key
   * went out until the call's audio is gone, the button is disabled. The audio outlives the call
   * by seconds, and nothing here knows of the call itself.
   */
  private hangUp(): void {
    if (this.hangingUp) return;
    this.hangingUp = true;
    this.endButton.disabled = true;
    void this.cb.callEnd().then((sent) => {
      if (sent) this.hangUpTimer = window.setTimeout(() => this.releaseHangUp(), HANG_UP_SETTLE_MS);
      else this.releaseHangUp();
    });
  }

  private releaseHangUp(): void {
    clearTimeout(this.hangUpTimer);
    this.hangUpTimer = undefined;
    this.hangingUp = false;
    this.endButton.disabled = false;
  }

  /**
   * Use the fewest lines in which every button is visible. The count goes on the stream root as
   * `--stream-toolbar-lines`, since stream.css derives both the toolbar's thickness and the room
   * left for the picture from it. More lines never make the picture's other side longer, so the
   * choice settles: it cannot flip back and forth between two counts.
   */
  private reflow(): void {
    this.reflowFrame = 0;
    const root = this.element.parentElement;
    if (!root) return;
    const horizontal = this.element.getAttribute("aria-orientation") === "horizontal";
    for (const lines of LINE_OPTIONS) {
      root.style.setProperty("--stream-toolbar-lines", String(lines));
      const overflows = horizontal
        ? this.element.scrollWidth > this.element.clientWidth + 1
        : this.element.scrollHeight > this.element.clientHeight + 1;
      if (!overflows) break;
    }
  }

  /** Reflect state without firing the callback. */
  setToggle(name: ToggleName, enabled: boolean): void {
    this.toggles[name].setAttribute("aria-pressed", enabled ? "true" : "false");
  }

  isToggled(name: ToggleName): boolean {
    return this.toggles[name].getAttribute("aria-pressed") === "true";
  }

  private group(): HTMLElement {
    const g = document.createElement("div");
    g.className = "stream-toolbar-group";
    this.element.appendChild(g);
    return g;
  }

  private button(title: string, iconName: string): HTMLButtonElement {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "stream-toolbar-button";
    b.title = title;
    b.setAttribute("aria-label", title);
    b.innerHTML = icon(iconName);
    return b;
  }

  private keyButton(title: string, iconName: string, keycode: number): HTMLButtonElement {
    const b = this.button(title, iconName);
    let down = false;
    b.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      down = true;
      b.setPointerCapture(e.pointerId);
      this.cb.key(keycode, true);
    });
    const release = (): void => {
      if (!down) return;
      down = false;
      this.cb.key(keycode, false);
    };
    b.addEventListener("pointerup", release);
    b.addEventListener("pointercancel", release);
    b.addEventListener("lostpointercapture", release);
    b.addEventListener("keydown", (e) => {
      if ((e.key === "Enter" || e.key === " ") && !e.repeat) {
        e.preventDefault();
        this.cb.key(keycode, true);
        this.cb.key(keycode, false);
      }
    });
    return b;
  }

  /** A key pressed and let go at once: a click, where the device keys above follow the pointer down and up. */
  private tapKey(keycode: number): void {
    this.cb.key(keycode, true);
    this.cb.key(keycode, false);
  }

  private actionButton(title: string, iconName: string, onClick: () => void): HTMLButtonElement {
    const b = this.button(title, iconName);
    b.addEventListener("click", onClick);
    return b;
  }

  private toggleButton(title: string, iconName: string, name: ToggleName, initial: boolean): HTMLButtonElement {
    const b = this.button(title, iconName);
    b.setAttribute("aria-pressed", initial ? "true" : "false");
    b.addEventListener("click", () => {
      const next = b.getAttribute("aria-pressed") !== "true";
      b.setAttribute("aria-pressed", next ? "true" : "false");
      this.cb.toggle(name, next);
    });
    return b;
  }
}
