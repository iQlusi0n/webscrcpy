/**
 * Drag-and-drop file push onto the stream view: files dropped on the video area are pushed to
 * `/sdcard/Download/<name>` over one shared `/ws/files` client, one at a time, with a small
 * progress toast in the container. A file that already exists there is replaced only after the
 * user says so in the toast.
 */
import { FilesClient } from "../filesClient.ts";

export const DROP_TARGET_DIR = "/sdcard/Download";
const TOAST_HIDE_MS = 4000;

/** Target path for a dropped file: basename only, so a crafted name cannot escape the directory. */
export function dropTargetPath(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? "";
  let safe = "";
  for (const ch of base) if ((ch.codePointAt(0) ?? 0) >= 0x20) safe += ch;
  safe = safe.trim();
  return `${DROP_TARGET_DIR}/${safe.length === 0 || safe === "." || safe === ".." ? "dropped-file" : safe}`;
}

export class DropPush {
  private readonly toast: HTMLElement;
  private toastTimer: number | undefined;
  private destroyed = false;
  private queue: Promise<void> = Promise.resolve();
  private client: FilesClient | null = null;
  /** settles the replace prompt that is on screen, if any */
  private answerPrompt: ((replace: boolean) => void) | null = null;

  constructor(
    private readonly serial: string,
    private readonly target: HTMLElement,
  ) {
    this.toast = document.createElement("div");
    this.toast.className = "stream-drop-toast";
    this.toast.setAttribute("role", "status");
    this.toast.hidden = true;
    target.appendChild(this.toast);
    target.addEventListener("dragover", this.onDragOver);
    target.addEventListener("dragleave", this.onDragLeave);
    target.addEventListener("drop", this.onDrop);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.target.removeEventListener("dragover", this.onDragOver);
    this.target.removeEventListener("dragleave", this.onDragLeave);
    this.target.removeEventListener("drop", this.onDrop);
    this.target.classList.remove("stream-drop-active");
    this.answerPrompt?.(false);
    clearTimeout(this.toastTimer);
    this.toast.remove();
    this.client?.close();
    this.client = null;
  }

  // ---------------------------------------------------------------- drag events

  private readonly onDragOver = (e: DragEvent): void => {
    if (!e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    this.target.classList.add("stream-drop-active");
  };

  private readonly onDragLeave = (): void => {
    this.target.classList.remove("stream-drop-active");
  };

  private readonly onDrop = (e: DragEvent): void => {
    this.target.classList.remove("stream-drop-active");
    const files = e.dataTransfer?.files;
    if (!files || files.length === 0) return;
    e.preventDefault();
    for (const file of Array.from(files)) {
      this.queue = this.queue.then(() => this.pushOne(file));
    }
  };

  // ---------------------------------------------------------------- push

  private async pushOne(file: File): Promise<void> {
    if (this.destroyed) return;
    const path = dropTargetPath(file.name);
    const name = path.slice(DROP_TARGET_DIR.length + 1);
    if ((await this.exists(path)) && !(await this.confirmReplace(name))) {
      this.showToast(`Skipped ${name}: kept the one in ${DROP_TARGET_DIR}`, true);
      return;
    }
    if (this.destroyed) return;
    this.showToast(`Pushing ${name}… 0%`, false);
    try {
      await this.files().push(path, file, (acked) => {
        const pct = file.size === 0 ? 100 : Math.min(100, Math.floor((acked / file.size) * 100));
        this.showToast(`Pushing ${name}… ${pct}%`, false);
      });
      this.showToast(`Pushed ${name} to ${DROP_TARGET_DIR}`, true);
    } catch (err) {
      this.showToast(`Push of ${name} failed: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  }

  /**
   * Whether the target is already on the device. Any stat failure counts as "not there": the push
   * that follows reports a real problem (unreachable device, unwritable directory) itself.
   */
  private async exists(path: string): Promise<boolean> {
    try {
      await this.files().stat(path);
      return true;
    } catch {
      return false;
    }
  }

  /** Asks in the toast whether to replace an existing file. Skip, Escape and teardown answer no. */
  private confirmReplace(name: string): Promise<boolean> {
    if (this.destroyed) return Promise.resolve(false);
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const answer = (replace: boolean): void => {
      this.answerPrompt = null;
      this.toast.classList.remove("stream-drop-prompt");
      this.toast.setAttribute("role", "status");
      this.toast.removeEventListener("keydown", onKeyDown);
      // back to the video area, so captured keys keep reaching the device
      this.target.focus({ preventScroll: true });
      resolve(replace);
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      answer(false);
    };
    const button = (text: string, replace: boolean): HTMLButtonElement => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "stream-drop-prompt-button";
      b.textContent = text;
      b.addEventListener("click", () => answer(replace));
      return b;
    };
    const label = document.createElement("span");
    label.textContent = `${name} already exists in ${DROP_TARGET_DIR}`;
    const skip = button("Skip", false);
    const actions = document.createElement("div");
    actions.className = "stream-drop-prompt-actions";
    actions.append(button("Replace", true), skip);
    clearTimeout(this.toastTimer);
    this.toastTimer = undefined;
    this.toast.replaceChildren(label, actions);
    this.toast.classList.add("stream-drop-prompt");
    this.toast.setAttribute("role", "alertdialog");
    this.toast.addEventListener("keydown", onKeyDown);
    this.toast.hidden = false;
    this.answerPrompt = answer;
    skip.focus({ preventScroll: true });
    return promise;
  }

  /** The shared /ws/files client, opened on first use and reopened after a close. */
  private files(): FilesClient {
    if (this.client) return this.client;
    const client: FilesClient = new FilesClient(this.serial, () => {
      if (this.client === client) this.client = null;
    });
    this.client = client;
    return client;
  }

  // ---------------------------------------------------------------- toast

  private showToast(text: string, autoHide: boolean): void {
    if (this.destroyed) return;
    this.toast.textContent = text;
    this.toast.hidden = false;
    clearTimeout(this.toastTimer);
    this.toastTimer = undefined;
    if (autoHide) {
      this.toastTimer = window.setTimeout(() => {
        this.toast.hidden = true;
      }, TOAST_HIDE_MS);
    }
  }
}
