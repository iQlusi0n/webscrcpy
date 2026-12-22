# webscrcpy

[![CI](https://github.com/iQlusi0n/webscrcpy/actions/workflows/ci.yml/badge.svg)](https://github.com/iQlusi0n/webscrcpy/actions/workflows/ci.yml)

Android screen mirroring and control from a browser. A single Bun binary pushes Genymobile's vanilla [scrcpy-server](https://github.com/Genymobile/scrcpy) to the phone over ADB and bridges its video/audio/control sockets onto one WebSocket; the browser decodes with WebCodecs and sends touch, keyboard, UHID mouse/keyboard, clipboard and files back.

<p align="center">
  <img src="docs/screenshots/stream.png" alt="A Pixel 8a mirrored in the browser: the toolbar with keys, screenshot, rotate, clipboard, input modes and the call buttons beside the live picture" width="860">
</p>

Inspired by [ws-scrcpy-web](https://github.com/bilbospocketses/ws-scrcpy-web) (behaviour, not code). Design records live in `docs/` — the short version: Bun, no native addons, no runtime downloads, `adb` is yours, HTTPS is your reverse proxy's job, phones over USB first.

## Screenshots

Taken in Chromium against the Android 14 emulator that CI uses.

<table>
  <tr>
    <td valign="top" width="50%"><img src="docs/screenshots/stream-landscape.png" alt="A landscape stream with the toolbar along the top and the stats overlay showing size, codec, encoder, bitrate and frame rates"><br>Landscape: the toolbar moves to the top; the stats overlay shows codec, encoder, bitrate and frame rates.</td>
    <td valign="top" width="50%"><img src="docs/screenshots/shell.png" alt="An interactive shell on the device in a terminal window"><br>An interactive shell on the device.</td>
  </tr>
  <tr>
    <td valign="top"><img src="docs/screenshots/files.png" alt="The file browser listing a folder on the device, with delete, download and upload"><br>File browser: upload, download and delete.</td>
    <td valign="top"><img src="docs/screenshots/devices.png" alt="The device list with a labelled device and its Connect, Configure, Shell and Files buttons"><br>Device list, live as devices come and go, with your own labels.</td>
  </tr>
  <tr>
    <td valign="top" align="center"><img src="docs/screenshots/configure.png" alt="Per-device stream settings: video codec, encoder, frame rate, bitrate and audio" width="300"><br>Per-device stream settings, from what the device reports it can encode.</td>
    <td valign="top" align="center"><img src="docs/screenshots/mobile.png" alt="The same stream view in a phone-sized browser window" width="230"><br>The same page in a phone-sized browser.</td>
  </tr>
</table>

## Requirements

- **`adb`** on the machine running the server: `sudo apt install adb` / `brew install android-platform-tools`. The server starts the daemon if it isn't running (or set `ADB_SERVER=host:port` to use one elsewhere).
- An Android device with USB debugging on (or wireless debugging after a one-time `adb pair` / `adb tcpip 5555`).
- A Chromium-based browser. Streaming needs a **secure context**: `http://localhost:8000` on the server machine, or `https://` through a reverse proxy from anywhere else (see below).

## Run

```sh
# from a release binary (linux-x64 or linux-arm64): https://github.com/iQlusi0n/webscrcpy/releases
curl -fLO https://github.com/iQlusi0n/webscrcpy/releases/latest/download/webscrcpy-linux-x64
chmod +x webscrcpy-linux-x64
./webscrcpy-linux-x64            # http://localhost:8000

# from source
bun install
bun run dev                      # builds the web bundle, runs the server with reload
bun run build                    # dist/webscrcpy single-file executable (+ dist/public)
bun run check                    # biome lint + tsc + bun test
bun run smoke --url http://127.0.0.1:8000   # device-path check: needs the server running and a device or emulator attached
```

## Configuration

| Env | Default | Purpose |
|---|---|---|
| `PORT` | `8000` | HTTP listen port. Binds all interfaces; put it behind a proxy or bind via firewall. |
| `DATA_ROOT` | `$XDG_DATA_HOME/webscrcpy` → `~/.local/share/webscrcpy` | `config.json`, `webscrcpy.db` |
| `ADB_PATH` | `adb` on `PATH` | explicit binary |
| `ADB_SERVER` | `127.0.0.1:5037` | existing adb daemon (`host:port`); if unset and closed, the server runs `adb start-server` |
| `ALLOWED_HOSTS` | — | comma-separated domain names accepted in the `Host` header (reverse proxy) |
| `APP_DOCKER` | — | `1` inside the image |
| `CONFIG` | `$DATA_ROOT/config.json` | path to the config file |
| `DEBUG` | — | `1` enables debug-level log lines |
| `SCRCPY_SERVER_PATH` | bundled 5.0 | override the pushed `scrcpy-server` jar (must be the same scrcpy version; unverified) |
| `AUTH_PASSWORD` | — | sets the single login password (not changeable in the UI while set). Omit to set one in Settings, or to run without login behind an authenticating proxy. |
| `CALL_AUDIO` | — | `1` turns on call audio (see below); needs PipeWire on the host |

`config.json` (`DATA_ROOT`) carries the same `port`, `allowedHosts`, `frameAncestors`. Env wins over file.

## Access control

One optional password, no user accounts. Two supported setups:

- **Password on** — set `AUTH_PASSWORD` or create one in Settings → Access. Every page, API call and WebSocket then needs the session cookie (30-day sliding; 5 wrong attempts in 5 minutes lock login for 15). Logging out revokes all sessions.
- **Password off** — the app is open to anyone who can reach the port; put an authenticating reverse proxy in front (Traefik forward-auth, Caddy `basic_auth`, nginx `auth_request`, an OIDC proxy). The app never sees credentials in this mode and that is intended: the proxy is the login.

Independently of login, Host allowlisting, Origin checks, a per-launch token cookie, `X-Frame-Options`/`frame-ancestors` and a same-origin Content-Security-Policy defend against DNS rebinding, CSRF, clickjacking and injected scripts.

```caddyfile
devices.example.com {
    reverse_proxy 127.0.0.1:8000
}
```

```nginx
location / {
    proxy_pass http://127.0.0.1:8000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header X-Forwarded-Proto https;
    proxy_read_timeout 1h;
}
```

## systemd

`contrib/systemd/webscrcpy.service` (user scope, starts at login) and `webscrcpy-system.service` (boot, dedicated user). Copy, edit `ExecStart`, enable.

## Docker

```sh
docker compose up -d             # builds the image from this checkout
# or the published image (linux/amd64 and linux/arm64):
docker run -d -p 127.0.0.1:8000:8000 -v wsdata:/data --device /dev/bus/usb ghcr.io/iqlusi0n/webscrcpy
```

USB-first, so the container needs a path to the phone. `docker-compose.yml` shows both: the host runs the adb daemon (`adb -a nodaemon server`) and the container uses `ADB_SERVER=host.docker.internal:5037` (preferred — udev rules stay on the host), or pass `/dev/bus/usb` through and let the in-image `adb` own the device. Everything mutable is on the `/data` volume.

## Call audio (optional)

Talk and listen to the phone's calls from the browser. The host becomes the phone's Bluetooth hands-free headset, and a stream's toolbar gets a group of call buttons: answer, hang up, call audio (the headset), and while that is on, mute and a choice of microphone and speaker. You dial on the mirrored screen. Needs a Linux host with a Bluetooth adapter and PipeWire 1.4 or newer; the container image cannot do it.

1. `sudo apt install pipewire wireplumber libspa-0.2-bluetooth`, then pair the phone with the host once (`bluetoothctl`: `scan on`, `pair`, `trust`).
2. Copy `contrib/wireplumber/50-webscrcpy-handsfree.conf` to `~/.config/wireplumber/wireplumber.conf.d/` of the user the server runs as and restart WirePlumber. A server under the system unit needs a PipeWire session for its user as well: `contrib/systemd/call-audio.conf` lists the steps.
3. Start the server with `CALL_AUDIO=1`.

What to know before switching it on:

- **The phone sends every call to the host** while the two are connected over Bluetooth, whether or not a browser is listening. To take a call on the phone itself, pick another audio route on its call screen.
- The WirePlumber file is not optional. Without its last rule the host plays the far end on its own output and feeds its own input into the call, and a host without a sound card sends the caller's voice straight back to them.
- Call audio has no protection of its own yet: whoever can open the page can hear and speak in a call. Set a password.
- The headset button pulses while a call is up and this browser has not switched call audio on; it shows red while your microphone is in the call, and the bar under the mute button is your microphone's level.
- One browser talks at a time; others can listen, and take the microphone with the button that replaces mute for them.
- Hang up asks the phone first and sends its key only into a telephone call, ringing or connected: with no call, Android takes that key for "sleep". Answer with nothing ringing opens the dialler.
- Each direction is 64 kbit/s of audio (G.722); it was 256.
- Sound takes about a quarter of a second to get from the browser into the call, more than half of it in Bluetooth and the phone. With loudspeakers the browser's echo cancellation has to keep the caller from hearing themselves, which was not tried; use a headset if they do.

## Features

Device list (live via `track-devices`) · stream with H.264/H.265/AV1/VP8/VP9 + Opus/AAC/FLAC/PCM · touch, scroll, keyboard, text, UHID keyboard+mouse (pointer lock), D-pad mode for TVs · clipboard both ways · screenshot · stats overlay · per-device stream settings · interactive shell (`shell,v2,pty`) · file browser (list/upload/download/delete over `sync:`) · sleep/wake · labels · optional password · dark/light theme · call audio over the host's Bluetooth (optional).

Not in v1: network scanning, QR pairing, in-app HTTPS, in-app updates, Windows.

## License

MIT. `assets/scrcpy-server` is scrcpy-server v5.0 by Genymobile, Apache-2.0, verified against the release's signed `SHA256SUMS.txt`. `THIRD_PARTY_LICENSES` has the licence of everything a release redistributes; it ships with every release and inside the image.
