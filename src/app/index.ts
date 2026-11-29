import "./ui/theme.css";
import "./ui/app.css";
import type { UserSettings } from "@common/api.ts";
import { api, errorMessage, onUnauthorized } from "./api.ts";
import { AppContext, applyTheme, cachedTheme, cacheTheme, clearCachedTheme } from "./ui/context.ts";
import { renderHome } from "./ui/home.ts";
import { renderLogin } from "./ui/loginView.ts";
import { Modal } from "./ui/modal.ts";

const prefersLight = matchMedia("(prefers-color-scheme: light)");

// First paint: the cached saved theme, else the OS preference (theme.css already painted that
// before this script ran). The server's saved theme overrides it once settings load.
applyTheme(cachedTheme() ?? (prefersLight.matches ? "light" : "dark"));

const rootEl = document.getElementById("app");
if (!rootEl) throw new Error("#app missing");
const root: HTMLElement = rootEl;

let teardown: (() => void) | null = null;
let ctx: AppContext | null = null;
let bootstrapping = false;

async function bootstrap(): Promise<void> {
  if (bootstrapping) return;
  bootstrapping = true;
  teardown?.();
  teardown = null;
  Modal.closeAll();
  try {
    const config = await api.config();
    if (config.auth.mode === "password" && !config.auth.loggedIn) {
      ctx = null;
      renderLogin(root, () => void bootstrap());
      return;
    }
    const saved = await api.settings.get().catch(() => null);
    const settings: UserSettings = saved ?? {};
    if (settings.theme === "dark" || settings.theme === "light") {
      applyTheme(settings.theme);
      cacheTheme(settings.theme);
    } else if (saved) {
      // The server answered and holds no theme: a stale cache must not keep overriding the OS preference.
      clearCachedTheme();
      applyTheme(prefersLight.matches ? "light" : "dark");
    }
    ctx = new AppContext(config, settings, () => void bootstrap());
    teardown = renderHome(root, ctx);
  } catch (err) {
    root.textContent = "";
    const msg = document.createElement("div");
    msg.className = "empty-state";
    msg.textContent = `cannot reach the server: ${errorMessage(err)}`;
    const retry = document.createElement("button");
    retry.className = "btn";
    retry.textContent = "Retry";
    retry.style.marginTop = "12px";
    retry.addEventListener("click", () => void bootstrap());
    msg.append(document.createElement("br"), retry);
    root.appendChild(msg);
  } finally {
    bootstrapping = false;
  }
}

onUnauthorized(() => {
  // A 401 after bootstrap means the session was revoked (logout elsewhere, server restart).
  if (ctx) void bootstrap();
});

void bootstrap();
