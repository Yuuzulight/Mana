# Satellite Mode (Thin Remote Launcher)

Satellite Mode (#707) lets you talk to Mana from a laptop or second PC while your models, memory, tools, and GPU stay on your main desktop.

## How It Works

- **Desktop (Host):** Runs `node-bot`, llama.cpp, Whisper, TTS, and your memory store.
- **Satellite (Client):** Runs only `Mana.NativeLauncher` pointed at the desktop URL. When `BackendBaseUrl` is non-loopback, `ManaProcessManager` skips starting any local backend or model services—only microphone capture, speaker playback, overlay/captions, and the chat window run locally.
- **One Voice at a Time:** `node-bot` tracks the active voice device (`/satellite/active-voice`). Speaking or waking Mana on a device claims voice ownership, tags spoken tray/caption broadcasts with `targetDeviceId`, and sends a `voice_interrupt` signal to the previous device so two rooms never talk over each other.

## Reachability: At Home and Away

Never open raw port `5005` directly to the public internet.

### At Home (LAN or Tailscale)
1. On the **desktop**, bind `node-bot` to your LAN or Tailscale interface (for example `MANA_BIND_HOST=0.0.0.0` in `node-bot/.env`) and ensure Windows Firewall allows inbound TCP `5005` on private/Tailscale networks.
2. On the **satellite**, use your desktop's LAN IP (`http://192.168.x.x:5005`), `.local` name (`http://desktop.local:5005`), or Tailscale address (`http://100.x.y.z:5005` or `http://desktop.tailnet-xxxx.ts.net:5005`).

### Away From Home (HTTPS Tunnel)
1. Configure a Cloudflare Tunnel (or authenticated HTTPS reverse proxy) pointing to `http://127.0.0.1:5005` on the desktop.
2. Set `CLOUDFLARE_TUNNEL_URL=https://mana.example.com` (or `MANA_TUNNEL_URL` / `MANA_ALLOWED_HOSTS`) in the desktop's `node-bot/.env` so `request-guard.js` allows the tunnel hostname while continuing to block arbitrary Host headers and public IP access.
3. On the **satellite**, enter the `https://` tunnel URL. `SatelliteUrlPolicy` rejects plaintext `http://` for public non-LAN/non-Tailscale hosts.
4. Note: if Cloudflare Access (and Mana's `#470` Access check) protects the tunnel hostname, the native satellite launcher cannot sign in through it, so use Tailscale for satellites away from home.

## Pairing & Device-Token Scoping

1. On the **desktop** (`Settings → Connections → Paired phones & devices`), click **Pair phone** to generate a single-use 6-digit pairing code (valid for 5 minutes).
2. On the **satellite** (`Settings → Connections → Satellite mode`), click **Pair with desktop…**, enter the desktop URL, a name for the laptop, and the 6-digit code (plus 2FA TOTP if `MOBILE_TOTP_SECRET` is configured).
3. The satellite receives a per-device token (`deviceType: "satellite"`) and stores it encrypted with Windows DPAPI (`ManaSettingsStore.SatelliteDeviceTokenProtected`).
4. Every HTTP request and WebSocket upgrade (`/ws/tray`, `/ws/captions`) authenticates with `x-device-token`.

### Security Boundaries
- Paired satellite tokens are scoped to voice, chat, sessions, status, overlay/tray/caption streams, and `/satellite/active-voice`.
- Privileged host-mutation and administration routes (`/admin/*`, `/mobile/devices*`, `/plugins*`, `/skills*`, `/approvals/*`, `/models/brain-provider`, `/editors/*`, `/terminal/*`, `/ws/vision-capture`) return `403 Forbidden` to device tokens.
- Revoking or rotating a device in `Settings → Connections` immediately invalidates its token, closes its active `/ws/tray` and `/ws/captions` WebSockets, and clears its active-voice ownership.
