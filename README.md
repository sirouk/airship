# Airship

**One static PWA. Any device. Any model. Your keys.**

Airship is an open-source agent workbench that runs in your browser. There is
no Airship backend. You can host the built files on any static host or CDN,
open them on a laptop, phone, or tablet, and connect the app directly to the
model and storage providers you choose.

Airship keeps the browser boundary honest:

- prompts go straight from your browser to the provider or gateway you chose;
- state Airship makes durable in a Vault destination is encrypted in the browser
  before it leaves the page;
- two paths are plaintext on purpose, and each says so where you choose it: a
  folder you open on this device is read and written in place, and a readable
  work bundle is ordinary JSON that anyone holding the file can read;
- provider credentials stay in page memory;
- local models stay on the current machine;
- the browser does not pretend to have host-root access, background daemons, or
  hardware isolation for its own plaintext.

## What Airship is for

- **Chat in parallel.** Multiple conversations can stream at once. Global UI
  actions stay responsive while one session is busy.
- **Switch agents.** Start with Echo for everyday tasks, Trace for research,
  or Forge for development. Each has its own conversations and workspace.
  Echo uses Aurora, Trace uses Dune with larger text, and Forge uses
  Nightfall with a compact layout.
- **Switch models lightly.** Each conversation records the exact provider and
  model that produced every turn. Changing a session's model is an in-place
  override for the next turn, not a hidden fork.
- **Use any provider.** One **Providers** surface covers OpenAI, Anthropic,
  xAI, Chutes, Venice, Phala, local Ollama or LM Studio, and optional custom
  endpoints.
- **Let the agent work.** The runtime combines chat, workspace tools,
  approvals, hybrid memory/context retrieval, browser Nodecode Lisp cells,
  and up to four joined worker conversations. New profiles start on
  **Auto Approve**: ordinary agent writes in the browser workspace can proceed,
  but execution, network and identity actions still ask. Choose **Ask First**
  or **Full Access** in the composer to change just that conversation, or
  change the default for future chats in **Profiles**. In a pending request,
  **Allow once** keeps your settings. The arrow beside it lets you pick a
  different policy for that chat; confirm with **Allow & set**.
- **Code and research in one place.** Airship includes a workspace editor,
  browser Git, a terminal, execution packs, and session traces you can inspect.
- **Choose when state becomes durable.** Start in ephemeral page memory. Move
  to encrypted Local Device storage, or to Google Drive when the static build
  has a Google OAuth client configured.
- **Open a folder on this device.** Chromium browsers can grant Airship one
  folder of your own. Airship reads and writes those files where they already
  are, keeps no copy, and reviews every non-read tool call that names them in
  *every* approval mode, because such a write cannot be undone.
- **Move work between devices.** *All conversations* → **Move work** writes one
  file holding the conversations you pick. A conversation that arrives in a file
  is readable here and continues by **Fork**: a file grants this device no
  approval mode and no model route.

## Storage ladder

The Vault selector offers two levels in a stock build:

1. **Ephemeral** — reloading clears the workspace and transcript. Unsent text
   drafts can survive a reload in the tab’s unencrypted session storage. For
   up to 14 days a separate record keeps IDs, message counts, storage mode,
   last activity and loss status, not chat text. Erase this record in Vault.
2. **Local Device** — encrypted OPFS/IndexedDB on this device, including
   draft text. [Enable a passkey](docs/LOCAL_DEVICE_VAULT.md) to require
   unlocking when you return. Keep your recovery key and an encrypted backup.

A third level, **Google Drive** (client-encrypted, app-scoped), is offered only
when the build carries a real Google OAuth *Web* client ID in
`VITE_GOOGLE_CLIENT_ID`. Without one the option is not shown and cannot be
selected, so a default `npm run dev` build compares two options, not three.

A folder you open on this device is a Workspace tier, not a Vault level: it
holds your own files where they already are, in the clear, and cannot hold the
journal, the profile catalog or the session records.

The repository also carries an S3-compatible object-store adapter with a
Cognito short-lived-credential reference, and a Walrus immutable-blob transport.
None of them reaches a stock build. The S3 adapter is imported only under
`VITE_AIRSHIP_ENABLE_LOCAL_LAB=1`, for the loopback MinIO development lab, and
the release gate fails any stock artifact that carries its request signing. The
Walrus transport is not wired into a product path at all. Treat both as
repository material for a host to compose and qualify, not as shipped
destinations.

Every connected durable Vault destination stores ciphertext, not plaintext. You
own the workspace keys. An attached device folder and a readable work bundle are
not Vault destinations and are not encrypted; both say so at the point of
choice.

## Quickstart

Requires Node.js 22.13 or newer (`engines` in `package.json`).

```bash
npm ci
npm run dev
# open http://localhost:4173
```

`npm run dev` and `npm run preview` bind `127.0.0.1:4173` with `--strictPort`,
so they fail rather than move if that port is busy.

Before any provider is connected, the composer answers with a deterministic
local demo transport, and says so on screen. It is a demo, not a model.

Then open **Providers** and connect one of these:

| Provider | Transport | Default endpoint |
| --- | --- | --- |
| OpenAI | direct browser API | `https://api.openai.com/v1` |
| Anthropic | direct browser API | `https://api.anthropic.com/v1` |
| xAI | direct browser API | `https://api.x.ai/v1` |
| Chutes | catalog + encrypted invocation | `https://llm.chutes.ai/v1` |
| Venice | encrypted text models | `https://api.venice.ai/api/v1` |
| Phala | TEE models via an encrypted gateway | `https://inference.phala.com/v1` |
| Ollama | loopback local | `http://127.0.0.1:11434` |
| LM Studio | loopback local | `http://127.0.0.1:1234` |
| Custom | OpenAI-compatible | your base URL |

Hosted Airship uses API keys for cloud providers. The Chutes and ChatGPT
sign-in buttons below are local preview options only. For local model servers, connect the
loopback server: Airship dials only its shipped allowlist — `127.0.0.1` and
`localhost` on ports 11434-11436 and 1234-1236 — and refuses any other host,
including a private-LAN address, before the request leaves the page. A custom
endpoint must use HTTPS and allow this page through CORS. Airship keeps
inference credentials in page memory and does not write them to storage, URLs,
provider descriptors, or logs.

For [local Chutes sign-in](docs/INFERENCE_PROVIDER_REGISTRY.md#local-chutes-sign-in),
build with `npm run build`, then run `npm run preview:chutes` instead of the
regular preview. Supply `AIRSHIP_CHUTES_CLIENT_SECRET` only to that preview
process, with `AIRSHIP_CHUTES_CLIENT_ID` for your own registration. Open
`http://127.0.0.1:4173/#connection` and choose **Sign in to Chutes**. The
grant requests `profile` and `chutes:invoke`. Never put the secret in a
`VITE_` variable or the provider card.

To [use your ChatGPT plan](docs/INFERENCE_PROVIDER_REGISTRY.md#local-chatgpt-plan),
run `npm run build` and `npm run preview`, open `http://127.0.0.1:4173/#connection`,
and choose **Continue with ChatGPT**. No extension or API key is required.
This sign-in is local only; requests count toward your plan or credits.
To use both sign-ins in the same tab, run only the configured
`npm run preview:chutes` preview and use that numeric address.

Use **localhost** for passkeys; local storage belongs to the exact origin.
[GitHub sign-in](docs/BROWSER_GIT.md#github-sign-in-and-repository-picker)
requires a matching GitHub App and Companion. Public snapshots do not.

**Providers → Optional local gateway** connects to an existing
[CCS / CLIProxy endpoint](docs/INFERENCE_PROVIDER_REGISTRY.md#ccs--cliproxy-gateway)
at `http://127.0.0.1:8317/v1`. It does not sign you in to any provider.
Use only a dedicated gateway key. The gateway can forward requests off-device.
Choose **Text only** before connecting if its upstream model does not support tools.

**Microphone** → **Speak** adds a transcript to the draft. Nothing is sent
to chat until you send it. **Waveform** → **Start voice** starts a conversation
with the selected model. It sends each spoken turn automatically, waits for tool
approvals as usual, reads the final answer, then listens again. Slash commands
stay in the draft. **Interrupt** skips playback. **End voice** stops listening
and playback; use **Stop** separately to cancel an active agent turn. Switching
conversations or hiding the tab ends voice.

With **Whisper** or local device input and **Device voice**, only text goes
to the selected chat model. It uses the same transport as typing, including
verified Chutes encryption. A text model does not need an audio endpoint.
After a setup interruption before any provider step was delivered, **Retry voice**
resends the unchanged transcript on request. Editing the draft, switching
connections or running tools invalidates that shortcut.

**On device** uses the browser’s local language pack. For English dictation
or conversation without browser recognition, choose **Whisper**. To include
it in a build, run `npm run semantic:prepare`, then `npm run speech:prepare`
before `npm run build`. The browser loads the pinned [Whisper tiny.en](https://huggingface.co/onnx-community/whisper-tiny.en)
model and shared runtime on demand (about 68 MB on first use). Both inputs
transcribe locally. Device playback requires a local speech synthesis voice.

Optional [OpenAI](https://developers.openai.com/api/docs/guides/speech-to-text)
or [Grok](https://docs.grok.com/developers/model-capabilities/audio/speech-to-text)
transcription sends audio over TLS. Optional [Grok speech](https://docs.grok.com/developers/model-capabilities/audio/text-to-speech)
sends reply text over TLS. These services need API keys, are billed separately,
and are outside the chat provider’s encryption boundary.

Open an exact file reference such as `README.md:7` in an assistant reply to
preview the saved file. **Open in editor** navigates to the matching line.
For item actions, right-click, press and hold on touch, or use **Shift+F10**
while focused. Try a message to branch from it, a file to open a terminal
there, or a Memory hit to find the source. For workspace-level actions,
use empty space in the file tree or the **New file** button. Arrow keys
move through the menu; **Escape** returns focus.

In **All conversations**, use the checkboxes, Cmd/Ctrl-click or Shift-click
to select several chats. Right-click a selection to pin, archive or delete it.
Find archived chats under **Archived**. [Deletion](docs/SESSION_LIBRARY.md#organizing-conversations)
asks you to confirm the exact list.

In **Terminal**, choose **Use sh** while Node starts. If Node can't start,
the [workspace shell](docs/TERMINAL_ENGINE_ARCHITECTURE.md) opens automatically.
It runs local commands and saves successful file changes. npm requires Node.

Search Memory by keyword or hybrid ranking to find passages and explore their
relationships. **Graph** and **Index** keep the same search. Expand a result's
source details to check the revision, or open the match in the editor.

In **Vault**, choose where to save, then create a workspace or open an
existing one. Save the recovery key before confirming a new device Vault.
Expand **Storage controls** for erase and wipe actions.

New profiles use **Auto Approve**. For a pending request, **Allow once**
keeps the policy. To change it for this chat, use the adjacent menu and
confirm **Allow & set**. Edits to attached device folders always ask.

[Browser Nodecode](docs/NODECODE.md) documents the supported
Lisp forms, cell lifecycle, forks, and upstream update check.

## Honest browser boundary

A browser can host a fast agent loop, a real virtual workspace, encrypted state,
streaming inference, and sandboxed execution packs.

A browser cannot safely claim:

- arbitrary host shell or filesystem access — one folder you explicitly grant
  through the Chromium File System Access API is not arbitrary access: it is a
  single directory, for this browser profile, revocable, and unavailable in
  browsers without that API;
- reliable work after the OS suspends the tab;
- secrecy from your own OS, browser, extensions, or DevTools; or
- stronger remote-provider guarantees than the client can independently verify.

Airship uses three connection boundary labels:

- **`provider-tls`** — a remote provider connection over TLS;
- **`loopback-local`** — the turn stayed on the current machine;
- **`loopback-proxy`** — a gateway on this machine can forward the turn remotely.

The official Chutes, Venice and Phala presets require application-layer encryption
to a verified key. Airship starts checking Chutes in the background when you
activate a model or start a new chat. A refresh outage does not interrupt a
reply. Without a valid check for the selected key, sending waits. Open the
**Intel TDX · key bound** label under a reply to see when the key was checked
and whether the final request started, shared or reused a check. A matching
check can be reused for up to two minutes. This is not a signed conversation.

Phala’s public catalog does not check your API key. The first message does.
[Phala recommends server-side keys](https://docs.phala.com/phala-cloud/confidential-ai/confidential-model/api-reference/overview);
only use your own key in an Airship build you trust. Airship verifies a pinned
Intel TDX gateway release and encrypts requests to it using OHTTP v3. This
does not verify the upstream model or hardware. For the latest reply, open
**Providers → Phala → Last reply → Check serving receipt** to check the
linked serving record. Reported GPUs and accelerator coverage are not an
independent check of GPU hardware or NVLink. The result stays in page memory.

See [THREAT_MODEL.md](docs/THREAT_MODEL.md) for the full trust model.

## Architecture guide

Start here:

- [CANON.md](docs/CANON.md) — current product definition and scope
- [PRODUCT_SPEC.md](docs/PRODUCT_SPEC.md) — user jobs and required behavior
- [ARCHITECTURE.md](docs/ARCHITECTURE.md) — runtime layering and data flow
- [THREAT_MODEL.md](docs/THREAT_MODEL.md) — assets, boundaries, and claim rules
- [INFERENCE_PROVIDER_REGISTRY.md](docs/INFERENCE_PROVIDER_REGISTRY.md) —
  provider connection and session rules
- [PROTOCOLS.md](docs/PROTOCOLS.md) — stable event and storage shapes
- [WORK_BUNDLE.md](docs/WORK_BUNDLE.md) — the one file that moves work between
  devices, and what a file may not carry
- [PRODUCTION_READINESS.md](docs/PRODUCTION_READINESS.md) — release gates and
  external launch work
- [RELEASE_GATE.md](docs/RELEASE_GATE.md) — what the static release gate blocks
  on, and the byte ceilings it enforces
- [DEPLOYMENT.md](docs/DEPLOYMENT.md) — serving the static build
- [LOCAL_FULL_SYSTEM_LAB.md](docs/LOCAL_FULL_SYSTEM_LAB.md) — reproducible local lab
- [EXTENSION_BRIDGE.md](docs/EXTENSION_BRIDGE.md) — optional companion extension
- [NODECODE.md](docs/NODECODE.md) — the default browser engine, cells, forks and upstream updates
- [PRIME.md](docs/PRIME.md) — compatibility for existing PRIME conversations
- [SIMPLIFICATION.md](docs/SIMPLIFICATION.md) — what the provider-neutral
  simplification removed, and why

Historical Chutes-era and pre-simplification documents live in
[docs/archive/](docs/archive/).

## Community and open source

- [LICENSE](LICENSE)
- [CONTRIBUTING.md](CONTRIBUTING.md)
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- [SECURITY.md](SECURITY.md)
- [Bug report template](.github/ISSUE_TEMPLATE/bug.yml)
- [Feature request template](.github/ISSUE_TEMPLATE/feature.yml)
- [Pull request template](.github/pull_request_template.md)

## Develop

```bash
npm ci
npx playwright install chromium   # once, for browser gates
npm run dev
npm run test
npm run check
npm run build
npm run preview
```

`npm run check` is the required gate. It runs both typechecks, the static
security check, `npm run test` (a lab build) and `npm run test:stock` (a stock
build), the extension package, the static build, the release gate, and the
mobile browser gate. Its browser step starts servers on `127.0.0.1:4173` and
`127.0.0.1:4174`, so free those ports first.

The loopback development lab is opt-in and needs Docker with Compose. It is
composed into a build only by `VITE_AIRSHIP_ENABLE_LOCAL_LAB=1`, which
`npm run lab:start` sets for the dev server it owns; a stock build contains no
part of it.

```bash
npm run lab:start
npm run lab:status
npm run lab:test
npm run lab:stop
```

```bash
npm run test:e2e
npm run test:e2e:master
npm run test:e2e:static-host
npm run test:e2e:portability
npm run test:e2e:google-drive
```

To run the optional two-turn voice check, serve a speech-enabled build on
port 4173 with Chrome and a local playback voice installed. The only simulated
parts are the audio source and Ollama replies. On macOS:

```bash
say -v Samantha -r 163 -o /tmp/airship-phrase.wav --file-format=WAVE --data-format=LEI16@48000 '[[slnc 450]] Hello Airship. I have a question for you. What is the capital of France? [[slnc 2800]]'
AIRSHIP_TEST_SPEECH_WAV=/tmp/airship-phrase.wav npx playwright test e2e/local-inference-product-journey.spec.ts -g 'Whisper hears'
```

## Design lineage

Airship takes behavioral inspiration from Hermes Agent and implementation ideas
from `sirouk/claw-code` and `sirouk/claude-code-rs`, but it is a clean,
browser-first design rather than a source fork. See [LINEAGE.md](docs/LINEAGE.md).
