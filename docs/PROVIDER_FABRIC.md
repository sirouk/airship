# Provider-neutral inference fabric

Status: living connection and routing design for Airship's provider layer.

This document describes the fabric behind the **Providers** surface.

## Invariants

1. Airship may hold several provider connections at once.
2. Credentials stay in page memory.
3. Provider identity, connection identity, connection generation, model
   identity, and transport boundary are separate facts.
4. Model catalogs are runtime observations from each connected provider.
5. No provider gets a privileged trust tier, and no transport is selected by
   provider identity. The wire a descriptor declares — OpenAI Responses,
   Anthropic Messages, or OpenAI-compatible chat completions — chooses the
   transport, and that transport reads its catalog endpoint, inference
   endpoint and API-key contract from the descriptor it was given. The
   connection form in this build writes `openai-compatible` descriptors; the
   other two wires are reachable by a registered descriptor, not yet by a
   choice in the UI.
6. Remote providers are `provider-tls`. Direct local runtimes are
   `loopback-local`; a gateway that can forward requests is `loopback-proxy`.
   These labels describe the connection, not the evidence for a particular turn.

## Current provider set

| Provider | Protocol | Default endpoint | Boundary |
| --- | --- | --- | --- |
| OpenAI | OpenAI Responses | `https://api.openai.com/v1` | `provider-tls` |
| ChatGPT plan (local OSS only) | OpenAI Responses | `https://api.openai.com/v1` | `provider-tls` |
| Anthropic | Anthropic Messages | `https://api.anthropic.com/v1` | `provider-tls` |
| xAI | OpenAI Responses | `https://api.x.ai/v1` | `provider-tls` |
| Chutes | OpenAI-compatible | `https://llm.chutes.ai/v1` | `provider-tls` |
| Venice E2EE | OpenAI-compatible | `https://api.venice.ai/api/v1` | `provider-tls` |
| Phala | OpenAI-compatible | `https://inference.phala.com/v1` | `provider-tls` |
| Ollama | OpenAI-compatible | `http://127.0.0.1:11434` | `loopback-local` |
| LM Studio | OpenAI-compatible | `http://127.0.0.1:1234` | `loopback-local` |
| CCS / CLIProxy gateway | OpenAI-compatible | `http://127.0.0.1:8317/v1` | `loopback-proxy` |
| Custom | OpenAI-compatible | user supplied | `provider-tls` |

## Connection lifecycle

A candidate credential is staged in memory. Catalogs that require it borrow
it for discovery; Phala's public catalog does not. The provider descriptor,
connection, and models are published
only after that catalog returns a valid non-empty roster. Browsing the catalog
is local. Selecting a model never sends a hidden prompt; only a user turn
exercises inference access. Failed connection attempts must not destroy an
existing route.

After you activate a Chutes model or start a new chat with it, Airship can
begin checking the endpoint in the background. These GET requests identify
the deployment to Chutes but carry no conversation content. Connecting or
opening the catalog alone does not start a hardware check. You can type
while it runs. A failed background check leaves the draft alone and does not
create a reply or a run record. If no matching check is ready when you send,
the request waits for verification and stops if it cannot verify the key.

**Refresh models** reads the same connection's live directory. The verified
roster replaces the old one atomically; errors and empty replies keep the last
good list and timestamp. A removed model becomes unavailable, not silently
reassigned. Search matches IDs, labels and evidenced capabilities locally.
For ChatGPT plan eligibility and setup, see the [registry](INFERENCE_PROVIDER_REGISTRY.md).

Use the [gateway preset](INFERENCE_PROVIDER_REGISTRY.md#ccs--cliproxy-gateway)
with a dedicated gateway key. Airship does not forward provider OAuth grants.
For a remote API, open **Custom OpenAI-compatible endpoint** to supply
a name, HTTPS API base URL,
optional HTTPS model-catalog URL, API-key header, and bearer/raw key format.
The descriptor contains no credential and lasts for the current page lifetime.

## Session routing

Each turn records:

- provider ID;
- connection ID and generation;
- model ID;
- transport boundary.

That provenance is immutable for the completed turn. Later turns may use a new
model through the session's in-place model override event.

## Model switching

Changing a session's model is light:

- it is recorded as a session event;
- it applies on the next turn;
- it does not fork history by itself;
- earlier turns keep their original provider/model provenance.

## Dynamic HTTPS egress

The stock static build intentionally includes one `connect-src https:` grant so
a user can connect a browser-reachable HTTPS provider without rebuilding
Airship. The security gate still rejects wildcards, broad plaintext HTTP,
WebSocket schemes, non-loopback HTTP origins, and policy drift across
`index.html`, `public/_headers`, and `Caddyfile`.

This is a real egress tradeoff. Airship limits executable code to the shipped
same-origin bundle, validates custom provider URLs as credential-free HTTPS,
and sends the key only to the exact API and catalog origins the user entered.
The provider must also allow the Airship origin through CORS. Credentials stay
in page memory and never enter provider descriptors, URLs, storage, or logs.

## Interrupted generations

The browser waits for a complete [SSE event](https://html.spec.whatwg.org/multipage/server-sent-events.html#event-stream-interpretation)
and the provider's terminal signal, not for the TCP connection to close. A
dropped reader, incomplete event or missing finish reason is not a successful
completion. Pending tool calls cannot run on an unfinished generation or a
token-limit stop. Stop releases the turn even when an underlying verification
library cannot itself cancel its work.

Before any output, the normal three-attempt policy can recover an interrupted
encrypted setup read with fresh evidence, or an explicit HTTP 408, 429 or 503
refusal. Airship never automatically retries a sealed Phala turn, including
these HTTP refusals. Chutes handles 429 separately: a verification refusal waits for
`Retry-After` (one minute if hidden), up to 65 seconds, with one cancellable
retry before submission. A longer wait or a repeat refusal stops the attempt.
Discovery and encrypted invocation refusals report their stage without a
rapid automatic replay. After a POST with an unknown outcome, a gateway timeout, or partial
output, there is no automatic replay. The local journal key is not an
[idempotency guarantee](https://www.rfc-editor.org/rfc/rfc9110.html#section-9.2.2)
from the provider. Reconnect and review previous tool work and possible
provider usage before choosing to retry. A retry is not a stream resume.

## Honest claim language

The fabric distinguishes reachability, authorization, health, model discovery,
and successful invocation. A successful model listing does not imply a stronger
privacy, trust, or capability claim.

[Chutes streaming](https://chutes.ai/docs/inference/streaming/) requires a
finish reason inside decrypted content and a complete `[DONE]` marker. The
marker may be supplied by the outer stream and is never sufficient on its own.
Chutes v1 authenticates individual encrypted records, not their ordering or
the completeness of the transcript. Venice likewise needs decrypted answer
content, a finish reason and the terminal marker. A connection's latest
successful check is not evidence for a subsequent failed attempt.

### Phala gateway and serving receipt

The Phala preset uses OHTTP v3 for the public model catalog and chat. It
lists only records with `is_tee: true` and `/v1/chat/completions` in
`supported_endpoints`. The key goes inside the encrypted chat request, not
into discovery or outer headers. Each connection has its own channel. It
can reuse a confirmed, unexpired gateway key; the check time can therefore
precede the turn. Completion requires both a finish reason and `[DONE]`,
followed by the authenticated end of the encrypted stream.

Run details record a local gateway observation, not proof of which GPU
processed the prompt. **Check serving receipt** in Providers separately
requests and checks the latest completed reply's serving evidence. This
requires the same live connection. Changing the latest reply or disconnecting
invalidates the check. An unknown or refuted accelerator claim is not an
asserted one; even an asserted claim does not identify model weights.

Airship pins the immutable releases' `measurements.json` files, not values
learned from a running gateway. During the [announced rotation](https://github.com/Dstack-TEE/private-ai-gateway/releases/tag/gateway-stable-2027-01-01),
the accepted releases are `gateway-stable-2026-12-24` and
`gateway-stable-2027-01-01`. The withdrawn `gateway-stable-2026-12-31` is
not accepted. Review and verify new release assets before updating these
pins; retire the superseded release after rollout. A gateway that cannot
prove an accepted release is refused before sending a prompt.

### Venice and Chutes checks

The Venice preset lists only online text models advertising TEE attestation
and v1 E2EE. For each turn, the page requests a fresh nonce-bound report,
fetches public verification data from `https://pccs.phala.network`, checks the
Intel TDX quote locally with DCAP, and requires a current non-debug platform
and matching key. It encrypts system, user and assistant text before sending.
No tools, images, plaintext replies or plaintext fallback. A connected card
shows the most recent completed exchange in this page. A saved conversation's
local run details retain the last endpoint check for that turn, not the raw
quote or a signed transcript. The provider sees routing metadata.
GPU identity, software allowlisting and response signer verification are
not claimed. This does not change the session's `provider-tls` classification.

Run `AIRSHIP_LIVE_VENICE_REPORT=1 npx vitest run src/inference/providers/venice-e2ee.live.test.ts`
to check public hardware evidence and local encryption without a key or prompt
submission. Override the model with `AIRSHIP_VENICE_REPORT_MODEL` if retired.

For Chutes, select a public TEE model’s `chute_id` from the model catalog:

```sh
AIRSHIP_LIVE_CHUTES_REPORT='<public-chute-id>' npx vitest run src/inference/providers/chutes-e2ee.live.test.ts
```

This public GET-only check samples the first returned instance. It checks
Intel DCAP, all four runtime registers and MRTD against **one** host policy
row from `https://api.chutes.ai/servers/tdx/measurements`. The quote must
pin the key that signed the matching attestation body, including the fresh
challenge. See the [version-specific limits](THREAT_MODEL.md#inference-posture-vocabulary).
The [deployment](https://github.com/chutesai/chutes-api/blob/main/api/instance/router.py#L845-L852)
must request exactly the number of distinct NVIDIA device keys that signed
reports. The [host](https://github.com/chutesai/chutes-api/blob/main/api/server/service.py#L357-L394)
can have more GPUs. This is not proof of invocation-key binding, GPU report
freshness, or firmware allowlisting. A real turn separately requires an
authenticated lease and a verified quote binding the exact invocation key.
Selecting a Chutes model or starting a new chat can start verification
before you type. No prompt is sent during this check. Without a valid check
for the recipient key, the first request still waits for verification.
The connection reuses the original check for up to two minutes from the
challenge [only for the same endpoint](THREAT_MODEL.md#inference-posture-vocabulary).
When a matching check is 90–120 seconds old, Airship can use it immediately
and try one background refresh. It does not poll an idle chat or extend the
original deadline.
Every request still gets a separate invocation nonce and encryption context.
If setup nearly consumes the
[nonce window](https://github.com/chutesai/chutes-api/blob/main/api/e2e/router.py#L153-L154),
Airship requests one replacement before submission, requiring the same
instance, key, configuration and deployment version with a different
unexpired nonce. If a scoped grant cannot read the individual report (HTTP
401 or 403), or the instance is unavailable (409) and another lease exists,
an explicitly public TEE chute may supply a public batch. If the original
instance is absent, Airship can verify another instance from the same
directory. Exactly one report must match the selected lease. Private
deployments never use this path and a malformed or stale report never
triggers it.

In Chat, open **Intel TDX · key bound** for the final exchange's **Run details**.
**Endpoint check** shows **New challenge** for a new check, **Shared concurrent
check** if the request waited for a matching check already underway, or
**Reused · matching endpoint** for a completed check still inside the window.
**TDX key checked at** retains the original check time, which can predate
the turn. Older records without a check type omit that row. The local record
does not authenticate the conversation or establish GPU freshness or model weights.

## Optional billable encrypted turn

From a trusted checkout with dependencies installed, run **one** command in
a private terminal. Enter a current encrypted model ID (not a Chutes UUID),
confirm the charge with `RUN`, then enter a temporary, narrowly scoped API
key at the hidden prompt. Never paste a key in the command or a Vite variable.

```sh
bash scripts/test-encrypted-turn.sh chutes
bash scripts/test-encrypted-turn.sh venice
bash scripts/test-encrypted-turn.sh phala
```

The key lives in the local test process environment, accessible to privileged
local tools. This is separate from the browser and its saved connections.
The production adapter lists models, checks evidence, then submits at most
one encrypted inference request with no tools. System: “This is a connection
test. Answer in one word.” User: “Reply with only the word OK.” A short reply
is requested, not a spending cap. The test requires a decrypted OK, an
authenticated completion check and the expected protocol. The Phala command
also checks the reply's serving receipt and reports accelerator coverage
separately. Its public catalog, attestation and receipt reads also travel in
sealed POSTs, not additional inference requests. Failures report a
stage and any available HTTP status, not provider bodies, keys or the reply.
If submission may have started, check usage before retrying. These Node
checks do not prove browser CORS, popup behavior or production-host policy.
