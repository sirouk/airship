# Local full-system lab

The local lab is a reproducible developer setup for the static Airship client,
a disposable S3-compatible vault target, and the normal browser workflows that
do not require a public deployment.

The lab is opt-in at build time. `VITE_AIRSHIP_ENABLE_LOCAL_LAB=1` composes the
S3 adapter, the loopback endpoint and the lab's selector copy into a build;
every other build carries none of it, and the release gate fails a stock
artifact that does. `npm run lab:start` sets that variable itself, for the Vite
server it owns, and also supplies a syntactically valid placeholder
`VITE_GOOGLE_CLIENT_ID` so the Drive route is reachable in the lab. A plain
`npm run dev` therefore shows neither the MinIO destination nor Google Drive.

## What it covers

- the Vite app on `http://127.0.0.1:4173`;
- disposable local storage infrastructure for Vault testing;
- sessions, workspace, editor, terminal, Git, and agent flows;
- local validation of the browser-only product boundary.

It does **not** fabricate third-party provider guarantees. If you want to test a
real cloud provider, connect it manually from the UI with a disposable key.

## Start

Requirements: Node.js 22.13+, Docker with Compose, and repository dependencies.
`npm run lab:start` owns port 4173; stop any other dev server first.

```sh
npm ci
npm run lab:start
npm run lab:status
```

Useful helper commands:

```sh
npm run lab:logs
npm run lab:storage
npm run lab:test
```

`npm run lab:storage` starts MinIO only and no Vite, for a caller that owns its
own web server — the Playwright matrix needs a server with no synthetic Google
registration. `npm run lab:test` builds and gates a *stock* artifact even when
the lab flag is exported in your shell.

## Stop

```sh
npm run lab:stop
```

The lab is intentionally disposable. It is for local integration work, not for
long-lived personal data.

## Apple Silicon fallback when the container registry is unavailable

For this local test only, use the archived [MinIO server](https://github.com/minio/minio/releases/tag/RELEASE.2025-09-07T16-13-09Z)
and [mc client](https://github.com/minio/mc/releases/tag/RELEASE.2025-08-13T08-35-41Z)
release assets. These are unsupported legacy binaries. Do not expose them to a
network or use personal data. No Docker volume or global install is needed.
With repository dependencies installed and loopback port 9900 free:

```sh
tools=$(mktemp -d)
curl -q -fsSL --proto '=https' -o "$tools/minio" https://github.com/minio/minio/releases/download/RELEASE.2025-09-07T16-13-09Z/minio.darwin-arm64.RELEASE.2025-09-07T16-13-09Z
curl -q -fsSL --proto '=https' -o "$tools/mc" https://github.com/minio/mc/releases/download/RELEASE.2025-08-13T08-35-41Z/mc.darwin-arm64.RELEASE.2025-08-13T08-35-41Z
chmod 700 "$tools/minio" "$tools/mc"
node scripts/local-lab.mjs native-storage "$tools"
```

The command checks both SHA-256 digests against the pinned release values
before executing anything, starts a foreground loopback-only server with its
console off, creates a fresh disposable bucket and runs `test:vault:live`.
It uses only the built-in public lab fixtures. Never supply real credentials.

Leave it running. In another terminal, with Playwright Chromium installed and
ports 4173 and 4174 free, run:

```sh
npm run test:e2e -- e2e/vault-auto-adoption.spec.ts --workers=1
```

This checks encrypted adoption, saving and reopening in fresh browser
contexts. For a separately managed lab UI, an optional last argument such as
`4877` replaces the default UI port in MinIO's loopback CORS origins. The
normal Playwright configuration uses 4173. Press Ctrl+C in the storage
terminal to stop MinIO and remove its temporary data and client configuration.
The downloaded binaries stay in `$tools` until you discard them. Do not use
`lab:stop` for this mode; that command owns the Docker lab.
