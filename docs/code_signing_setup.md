# Code Signing

Mana's Windows builds are unsigned, so Windows SmartScreen shows an "Unknown
Publisher" warning on every install and update (issue #119). This covers
both desktop apps (see [BUILD_DESKTOP.md](../BUILD_DESKTOP.md)):

- **v1:** `scripts/build-release.ps1` packages the native launcher with
  Velopack (`vpk pack`) and no signing step.
- **v2:**
  - `v2-release.yml` already passes `APPLE_SIGNING_IDENTITY` for macOS.
  - It also passes `TAURI_SIGNING_PRIVATE_KEY`, which signs update bundles
    for Tauri's updater. That isn't Authenticode, so it doesn't stop
    SmartScreen.
  - Nothing signs the Windows installer yet.

## Getting a certificate

Since June 2023, the CA/Browser Forum requires every new public
code-signing certificate (OV and EV) to keep its private key on a FIPS 140-2
Level 2+ hardware token or cloud HSM. A CA no longer hands out a downloadable
`.pfx`, so there are two real paths.

### Option A: Azure Artifact Signing (recommended)

Microsoft's cloud signing service (formerly "Trusted Signing"). The private
key never leaves Microsoft's HSM, and signing is an API call, which is what
a hosted GitHub Actions runner needs.

- **Cost:** $9.99/month for up to 5,000 signatures on one certificate profile.
- **Eligibility:** individual developers are currently limited to the USA and
  Canada; organizations are also covered in the EU and UK. Confirm this
  before signing up.
- **Authentication:** Azure Entra ID environment variables (`AZURE_TENANT_ID`,
  `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`) as GitHub Actions secrets.

Sign-up: https://azure.microsoft.com/en-us/products/artifact-signing

### Option B: Traditional CA cert + USB token

A standard Authenticode cert from a CA (DigiCert, Sectigo, SSL.com,
GlobalSign, etc.) on a hardware token.

- **Cost:** roughly $100-500/year depending on CA and validation level, plus
  the token.
- **Validity:** at most 460 days from March 2026 (CA/Browser Forum Ballot
  CSC-31), so plan for renewals.
- **CI:** a physical token can't plug into GitHub's hosted runner. Either
  sign locally and upload the built release by hand, or use the CA's own
  cloud-signing add-on (SSL.com eSigner, DigiCert KeyLocker, Sectigo) if it
  has one.

## Wiring it in

Once a certificate exists, it needs a signing step in each release path:

- **v1 (Velopack):** `vpk pack` can sign the files it packages; see Velopack's
  code-signing docs for the signtool and Azure options. Add the flags in
  `scripts/build-release.ps1` and the secrets to `release.yml`.
- **v2 (Tauri):** set Tauri's Windows signing config (`bundle.windows` in
  `mana-desktop/src-tauri/tauri.conf.json`, a certificate or a custom sign
  command) and add the secrets to `v2-release.yml`.

Choosing and paying for a certificate is Yuuzulight's decision. The wiring
can follow once the credentials exist.

The old `CSC_LINK`/`CSC_KEY_PASSWORD` setup was for electron-builder, which
left with the Electron client in #479.
