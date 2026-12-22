/**
 * The choice of microphone and speaker for call audio: a small panel over the picture, opened
 * from the toolbar while call audio is on. Only the choosing is here; callAudio.ts knows the
 * devices and applies the choice.
 */
import type { CallAudioDevice, CallAudioDevices } from "./callAudio.ts";

export interface CallPanelCallbacks {
  /** a device id, or "" for the system's default */
  microphone(id: string): void;
  speaker(id: string): void;
}

const DEFAULT_LABEL = "System default";

export class CallPanel {
  readonly element: HTMLElement;
  private readonly microphone: HTMLSelectElement;
  private readonly speaker: HTMLSelectElement;
  private readonly speakerRow: HTMLElement;

  constructor(cb: CallPanelCallbacks) {
    this.element = document.createElement("div");
    this.element.className = "stream-call-panel";
    this.element.setAttribute("role", "group");
    this.element.setAttribute("aria-label", "Call audio devices");
    this.element.hidden = true;
    this.microphone = document.createElement("select");
    this.microphone.addEventListener("change", () => cb.microphone(this.microphone.value));
    this.speaker = document.createElement("select");
    this.speaker.addEventListener("change", () => cb.speaker(this.speaker.value));
    this.speakerRow = this.row("Speaker", this.speaker);
    this.element.append(this.row("Microphone", this.microphone), this.speakerRow);
  }

  get open(): boolean {
    return !this.element.hidden;
  }

  /** Shows the panel with these devices; called again whenever they change while it is open. */
  show(devices: CallAudioDevices): void {
    fill(this.microphone, devices.microphones, devices.microphone);
    fill(this.speaker, devices.speakers, devices.speaker);
    // no speakers listed: this browser plays where the system says
    this.speakerRow.hidden = devices.speakers.length === 0;
    this.element.hidden = false;
  }

  hide(): void {
    this.element.hidden = true;
  }

  private row(name: string, select: HTMLSelectElement): HTMLElement {
    const label = document.createElement("label");
    label.className = "stream-call-panel-row";
    const text = document.createElement("span");
    text.textContent = name;
    label.append(text, select);
    return label;
  }
}

function fill(select: HTMLSelectElement, devices: readonly CallAudioDevice[], chosen: string): void {
  const options = [{ id: "", label: DEFAULT_LABEL }, ...devices].map((device) => new Option(device.label, device.id));
  select.replaceChildren(...options);
  // a chosen device that is not there any more: the default is what plays
  select.value = devices.some((device) => device.id === chosen) ? chosen : "";
}
