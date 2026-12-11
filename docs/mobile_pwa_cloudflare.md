# Mana Mobile PWA Cloudflare Setup

This guide exposes the Mana backend through a dedicated Cloudflare-protected hostname for mobile PWA use. With the tunnel target below, Cloudflare Access protects the hostname, but all routes on `http://127.0.0.1:5005` are reachable behind Access; keep the hostname dedicated to Mana and rely on Mana's own passcode for the mobile app.

## Local prerequisites

- Mana backend starts successfully on `http://127.0.0.1:5005`.
- `MOBILE_PASSCODE_HASH` is set.
- `MOBILE_SESSION_SECRET` is set.
- `MANA_ALLOWED_HOSTS` (or `MANA_TUNNEL_URL`) names the tunnel hostname, e.g. `MANA_ALLOWED_HOSTS=mana.example.com`. `cloudflared` forwards the public hostname as the `Host` header, and Mana refuses unknown hostnames to block DNS rebinding (#670), so without this every tunnelled request gets a 403.
- `node-bot/data/` is ignored by Git.
- A Cloudflare account and domain are available for the tunnel hostname.

Generate a passcode hash from `node-bot`:

```powershell
cd D:\Mana\node-bot
$passcode = Read-Host -AsSecureString "Mana mobile passcode"
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($passcode)
try {
  [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) | node -e "const fs = require('fs'); const { hashPasscode } = require('./mobile-auth'); const pass = fs.readFileSync(0, 'utf8').replace(/\r?\n$/, ''); console.log(hashPasscode(pass));"
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
}
```

Generate a session secret:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

## Local test

Start Mana, then open:

```text
http://127.0.0.1:5005/mobile/app/
```

Unlock with the configured passcode.

## Cloudflare Tunnel

Install `cloudflared`, authenticate it, and create a tunnel that routes your chosen hostname to:

```text
http://127.0.0.1:5005
```

In Cloudflare Zero Trust, add an Access application for the hostname and allow only your email or identity provider account.

Because this tunnel routes the hostname to the full Mana backend, every backend route is reachable after Cloudflare Access login. Do not route other local services through this hostname, and keep Mana's mobile passcode enabled.

Optional hardening: in the Cloudflare Access application, restrict the application path to the mobile URL paths you intend to use, such as `/mobile/*`, if that fits your deployment. This is an Access policy boundary, not something enforced by the tunnel target itself.

Use a dedicated hostname such as:

```text
https://mana.example.com/mobile/app/
```

Do not expose unrelated local services through this tunnel.

## Mana's own Access check (#470)

To prevent a loosened dashboard policy (open signup, wrong email, or deleted Access app) from exposing Mana directly, configure Mana itself to verify `Cf-Access-Jwt-Assertion` on requests arriving via Cloudflare:

- `MANA_CF_ACCESS_TEAM`: Your Cloudflare Zero Trust team name (or `<team>.cloudflareaccess.com`).
- `MANA_CF_ACCESS_AUD`: The Access application's **Application Audience (AUD) Tag**.
- `MANA_CF_ACCESS_EMAILS`: Comma-separated list of allowed identity emails.

Set **all three** or **none**—a half-configured setup refuses every tunnel request fail-closed. Local requests from this PC carry no Cloudflare headers and are unaffected. Doctor's **Remote exposure** check reports whether this Access check is active or misconfigured.

## Phone install

On iPhone Safari:

1. Open the Cloudflare-protected Mana URL.
2. Complete Cloudflare Access login.
3. Unlock with the Mana passcode.
4. Use Share -> Add to Home Screen.

## Resume a paused task from your phone

1. On the PC running Mana, open `http://127.0.0.1:5005/admin/mobile-devices/mobile_devices_ui.html`. Use the admin token to create a pairing code.
2. In the unlocked phone app, open **Paused tasks**, enter the pairing code, and enter an authenticator code if pairing uses one.
3. Review the paused Deep Research or self-work task. Add an optional note and tap **Resume task** to hand control back to Mana.

The phone can resume a task at the specific pause it shows. Any approval the task needs to run a tool still follows its existing approval rules.

## Verification

- Open the app on cellular data, not Wi-Fi.
- Confirm an unauthorized browser gets Cloudflare's Access login page.
- Confirm a request with faked `cf-ray` and a missing or invalid token gets `403` from Mana.
- Confirm your own Cloudflare Access login returns `200`, and Mana's passcode is still required afterward.
- Send a text chat.
- Record a push-to-talk message.
- Close and reopen the PWA and confirm chats remain.
- Tap Send Summary and confirm the summary appears in `node-bot/data/mobile-summaries.json`.
