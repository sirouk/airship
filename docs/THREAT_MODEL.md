# Airship threat model

Status: current baseline for the simplified browser runtime.

## Protected assets

- prompts, model output, workspace content, and derived context;
- the files inside a folder the user attached from this device;
- provider credentials and storage capabilities;
- workspace keys and recovery material;
- session order, provenance, and approval history;
- availability and recoverability of user-owned encrypted state.

## Trusted for plaintext

- the current device OS and browser;
- the active Airship origin and loaded bundle;
- explicitly approved tools while they run;
- the provider the user chose for a remote turn;
- anyone who holds a readable work bundle the user exported.

Ordinary remote APIs receive plaintext after TLS termination. The encrypted
routes below are distinct: plaintext is intended for the selected endpoint,
not the intermediary. A compromised client or endpoint can still read it.

## Data leaving the browser

1. a remote turn to the selected inference endpoint. Dictation adds to the
   draft; starting a voice conversation authorizes automatic submission of
   recognized text, including any background speech picked up during listening.
   Tool permissions still apply. On-device recognition requires local processing;
   Airship does not silently fall back to remote speech. Selecting OpenAI or
   Grok transcription sends recorded audio to that service; selecting Grok
   playback sends the spoken excerpt of the final reply to Grok. These are
   separate billable TLS requests, even for encrypted or local chat. Airship
   journals submitted text, not microphone recordings;
2. a folder the user opened on this device, written in place through the
   Chromium File System Access API, with no copy and no undo;
3. a **readable** work bundle, which is ordinary JSON holding every message it
   carries. A **sealed** bundle instead uses the active Vault's AES-256-GCM
   envelope and can only be reopened by Airship against that same Vault.

Approved network tools also disclose request data to their destinations.
Vault object contents are client-encrypted before storage.

## Not trusted for plaintext

- static hosts and CDNs serving the bundle;
- object stores and vault providers;
- relays and companion transport helpers;
- non-enrolled devices.

These services may observe ciphertext sizes, timing, and account metadata, but
not plaintext session or workspace content through Airship's storage protocol.

## Inference posture vocabulary

| Label | Meaning |
| --- | --- |
| `loopback-local` | The turn stayed on the current machine via a loopback provider |
| `loopback-proxy` | The browser contacted a local gateway. Upstream routing, logging and billing belong to that gateway and can be remote. |
| `provider-tls` | A remote connection uses TLS; this does not establish hardware isolation |

CCS / CLIProxy is opt-in. The process listening on `127.0.0.1:8317` sees the
gateway key, prompts, selected model and any included tool or workspace data.
Only use a gateway you control. Airship does not authenticate the local process
or its upstream identity, and a model alias is not proof of encryption.
The browser rejects redirects and sends no cookies or existing provider grants.

These labels describe the connection. The official Chutes, Venice and Phala routes
also require encryption to an endpoint key bound to a verified TDX report.
Airship rejects failed evidence before submitting a prompt, and does not
downgrade these presets to ordinary chat completions. Custom URLs do not
inherit those checks. The successful request record uses
`encrypted-unattested` because endpoint checks do not verify the whole workload.

The [Phala preset](PROVIDER_FABRIC.md#phala-gateway-and-serving-receipt)
requires a pinned gateway release and a confirmed OHTTP key. Neither
catalog discovery nor the outer request carries the API key. The gateway
can read the authenticated inner request, including prompts and credentials.
The browser records a local gateway check only after authenticated stream
completion. This does not independently establish upstream accelerator
identity, retention policy or model weights. An optional serving-receipt
check is bound to the latest reply on that connection and may report
unknown or refuted accelerator coverage. It never upgrades session trust.

For [Chutes](https://chutes.ai/docs/core-concepts/security-architecture/),
Airship compares the non-debug TDX quote's MRTD and **all four** runtime
registers to the same row of the provider's own TDX list. Intel DCAP must
report a current platform. The list is not an independently maintained
allowlist. The quote must pin the responder certificate's public key; that
key must verify the signature over the exact response body, including the
fresh challenge, quote and matching hardware evidence. For a public TEE
deployment a 401 or 403 on the individual report can use a public batch.
An HTTP 409 (unavailable instance) can also use that batch if it omits the
unavailable instance and another leased instance is available. A report for
the unavailable instance contradicts the refusal and stops verification.
No credential accompanies the public request.
Only TDX reports are requested. When the chosen instance is missing from
the batch, another listed lease with exactly one report may be selected
before verification. A bad signature or key binding never triggers this
substitution.

Activating a Chutes model or starting a new chat with it can trigger
background GETs for endpoint discovery and verification. Chutes can observe
the deployment choice before the first turn. These requests contain no prompt
or workspace content. Evidence is still required **before submission**.

Each Chutes invocation discovers a new lease, uses its own invocation nonce
and encrypts separately. Within one connection Airship can share a pending
hardware check and reuse a successful one for **two minutes from the challenge**,
only when the current directory still lists the same chute, instance, exact key,
configuration and version. After 90 seconds a still-valid check can refresh in
the background, including during a long answer. Neither reuse nor a pending
or failed refresh extends the original 120-second window. An invalid proof
retires the cached check; an outage doesn't cancel an authenticated stream.
The receipt retains the original verification time, not the later send time.
This bounds, but does not eliminate, the interval in which a changed host
policy or revocation might go unnoticed. Reloading or reconnecting requires
verification again.

The **measured host version**, not the deployment version, selects the
[report format](https://github.com/chutesai/chutes-attest/blob/v0.12.0/web/src/reportData.ts).
Before 1.6.0 the quote binds the challenge and invocation key, not a workload.
From 1.6.0 it also binds the image digest, selected chute and listed launch
configuration, and the exact GPU and NVSwitch evidence texts. A failed
binding is never retried as an older format. Airship does not independently
pin or audit the image, model weights or serving code.

Distinct NVIDIA device signatures must match the deployment's requested
GPU count, which may be smaller than the measured host. Pinned device roots
do not establish GPU report freshness, revocation status, firmware policy
or NVSwitch authenticity. **The responder signature covers the attestation
body, not the conversation.** Receipt labels are local observations of the
final exchange, not a guarantee about other turns, tool use or routing.

## Main threats and controls

| Threat | Control | Residual risk |
| --- | --- | --- |
| Provider reads prompts | explicit provider choice; local providers for sensitive work | a connected remote provider sees plaintext |
| Storage reads durable state | client encryption, opaque object IDs, key separation | sizes and timing still leak |
| Storage rollback or fork | authenticated heads, immutable objects, conflict visibility | heads are authenticated, not fresh: a hostile store can serve an older authentic head or omit objects, and an isolated device may not notice |
| Credential leakage | page-memory custody, no URL/storage/log persistence | a compromised runtime can still read live secrets |
| Tool prompt injection | typed tools, approval policy, origin labeling, least privilege | a user can still approve a bad action |
| Tool writes to a real folder on the device | any non-read effect naming the mounted folder is reviewed in every approval mode, Auto Approve and Full Access included; the Terminal refuses the mount entirely; the attachment is keyed to one profile | an approved write lands on the user's own disk and cannot be undone |
| An imported file claims authority | a bundle may not carry `approvalModeOverride`, `modelOverride`, `contextPolicyOverride`, `headIncarnation` or `importedAt`; a replayed history grants no pin; a manifest whose system prompt does not hash to its own digest is refused; an imported conversation is read-only and continues by fork | a digest chain still proves only that events were not edited after they were written, never who wrote them |
| Model-written JavaScript escapes its kernel | dedicated worker-only eval CSP, private controller closure, per-generation capability, ambient-channel scrubbing, strict host frame/state/budget checks | CPU and memory denial remain bounded mainly by worker termination; approved tool effects still have their declared authority |
| Duplicate side effects after crash | operation IDs and journal-first execution discipline | external systems may still need reconciliation |
| XSS or malicious same-origin code | strict static-host security boundary and minimized dependencies | trusted same-origin code still sees plaintext |
| Device compromise | key wrapping, recovery, rotation, revocation flows | a compromised active device can read its plaintext |

## What the digest chain is not

Session journals, work bundles and receipts are unsigned local metadata. The
chain is self-certifying: any file can mint a chain that recomputes, so a chain
that verifies shows internal consistency and nothing about origin. Airship signs
no artifact, issues no attestation, and the release manifest states that it is
unsigned. `assessSessionHistory` reports `authenticity: not-proven` on purpose.

## Claim discipline

Do not claim "private inference", "zero knowledge", or remote confidential
execution for ordinary cloud API turns. Tie every trust claim to a specific data
flow and a control the client can actually observe.
