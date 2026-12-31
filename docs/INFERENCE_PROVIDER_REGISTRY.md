# Inference provider registry

Status: current provider-neutral connection contract.

Airship keeps provider credentials in page memory and exposes one generic
**Providers** surface. No provider gets a privileged transport or trust lane.

## Built-in provider entries

| Provider | Protocol | Default endpoint | Boundary |
| --- | --- | --- | --- |
| OpenAI | `openai-responses` | `https://api.openai.com/v1` | `provider-tls` |
| ChatGPT plan (local OSS only) | `openai-responses` | `https://api.openai.com/v1` | `provider-tls` |
| Anthropic | `anthropic-messages` | `https://api.anthropic.com/v1` | `provider-tls` |
| xAI | `openai-responses` | `https://api.x.ai/v1` | `provider-tls` |
| Chutes | `openai-compatible` | `https://llm.chutes.ai/v1` | `provider-tls` |
| Venice E2EE | `openai-compatible` | `https://api.venice.ai/api/v1` | `provider-tls` |
| Phala | `openai-compatible` | `https://inference.phala.com/v1` | `provider-tls` |
| Ollama | `openai-compatible` | `http://127.0.0.1:11434` | `loopback-local` |
| LM Studio | `openai-compatible` | `http://127.0.0.1:1234` | `loopback-local` |
| CCS / CLIProxy gateway | `openai-compatible` | `http://127.0.0.1:8317/v1` | `loopback-proxy` |
| Custom | `openai-compatible` | user supplied | `provider-tls` |

The boundary column describes the network connection. The Chutes, Venice and Phala
presets also require [application-layer encryption](PROVIDER_FABRIC.md).
For Chutes, the endpoint above lists models; encrypted chat goes to
`https://api.chutes.ai/e2e/invoke`. Using a custom endpoint with the same
model name does not enable those checks.
Phala's official host requires the encrypted preset. The catalog is public:
Airship reads it over the verified gateway channel without a key and offers
only TEE models that advertise chat completions. Listing models does not
check account access. [Phala recommends server-side keys](https://docs.phala.com/phala-cloud/confidential-ai/confidential-model/api-reference/overview);
using a personal key in this tab requires accepting the browser risk.

## Connection rules

- The hosted static build connects cloud providers with browser-direct API keys.
  OpenAI API billing is separate from a ChatGPT plan. The local OSS build has
  a separate, user-initiated ChatGPT registration described below.
- The [Anthropic subscription rules](https://code.claude.com/docs/en/legal-and-compliance)
  do not permit this third-party app to use Claude subscription tokens.
  [Claude Platform OAuth](https://platform.claude.com/docs/en/manage-claude/oauth-apps/overview)
  supports identity and linked organization billing, not consumer subscription
  inference. Linked billing requires an OAuth app and a backend that authenticates
  with the operator’s identity provider. Airship's static page has neither.
- [xAI inference](https://docs.x.ai/developers/rest-api-reference/inference/responses)
  uses API keys here. The [xAI authorization server](https://auth.x.ai/.well-known/openid-configuration)
  advertises device authorization, but that does not provide an Airship client
  registration or permission to use a Grok subscription. The separate
  [Grok Build OAuth application flow](https://docs.grok.com/build/agents-window/security/oauth-applications#scopes)
  requires a client secret and uses `cursor.com` for authorization and
  `api2.cursor.sh` for tokens, not `auth.x.ai`. Its scopes exclude Grok Build
  CLI and SDK sign-in, Grok Bot use, and viewing or managing model access.
- Local providers are explicit loopback connections.
- Inference API keys and access tokens stay in page memory. They are not
  written to session storage, durable vaults, logs, or URLs. The optional
  Chutes preview handles the authorization-code exchange locally.
- Provider catalogs contribute provider metadata only. Models are runtime data
  discovered from each connected provider's own listing.

## Local Chutes sign-in

This is an opt-in local preview, not a hosted-site login. No Companion is
required. Standard previews and hosted builds retain the Chutes API-key card.

1. Use a Chutes OAuth application registered for the exact redirect
   `http://localhost:4173/auth/chutes/callback`. The requested permissions
   are `profile` and `chutes:invoke`. Airship does not request account
   management or billing permissions.
2. Build the root-path site with `npm run build` **without** the secret.
   Free port 4173. Supply `AIRSHIP_CHUTES_CLIENT_SECRET` to the preview
   process through your local secret manager. Set `AIRSHIP_CHUTES_CLIENT_ID`
   to the matching public ID for your own registration; omitting it selects
   the Airship registration and requires its matching secret. Never put the
   secret in source, browser settings, a build variable or a `VITE_` variable.
3. Run `npm run preview:chutes`. Open `http://127.0.0.1:4173/#connection`,
   select **Sign in to Chutes** and approve in the popup. Choose a model
   from the connected card. **Continue with ChatGPT** works in this same
   tab. If you already use `http://localhost:4173`, Chutes still works there;
   that origin has its own vault and drafts. To connect without OAuth,
   select **Use an API key instead**.

The preview binds only to IPv4 loopback. It keeps the PKCE verifier and
pending callback in memory for at most five minutes. The registered callback
stays on `localhost` for both addresses. It clears the popup query and, for
a numeric opener, returns only the random state to `127.0.0.1:4173`. The
authorization code stays with the preview. Only the initiating tab can finish
the exchange. If you cancel, close any remaining Chutes
window. A late return cannot finish a cancelled flow.

The preview discards refresh tokens. The page uses the access token for
catalog discovery and encrypted inference until expiry, disconnect or
reload. Sign in again to reconnect. Disconnect removes the local grant;
it does not revoke access at Chutes. A successful sign-in does not prove
that a specific endpoint can supply the required attestation evidence.

## Local ChatGPT plan

Run `npm run build` and `npm run preview`, then open
`http://127.0.0.1:4173/#connection` and choose **Continue with ChatGPT**.
No extension or API key is needed. The same numeric address works with
`npm run preview:chutes` when that preview is configured. From the root build on
`http://localhost:4173`, the OpenAI card can open setup in a new tab at the
numeric address. Its vault and drafts are separate; the original tab is unchanged.

This uses [OpenAI's local OSS protocol](https://developers.openai.com/siwc/token-sharing-open-source/sign-in),
not a first-party client ID. On root-path Vite development and preview servers
bound to `127.0.0.1` on port 4173 or 8080, a same-origin GET to
`/auth/chatgpt/keys` retrieves only the issuer’s public signing keys. It
does not forward browser headers, accept credentials, follow redirects,
cache keys, or relay token exchanges or inference. Other local static
hosts on these origins need the **development** Companion for key lookup
and must serve the Airship document at `/auth/callback`. Hosted builds do
not enable this flow. A one-use same-origin channel returns the authorization code;
the page handles S256 PKCE, signed ID-token checks and plan permission checks.
The public installation ID, issued registration ID and a digest of its verified
subject binding survive reload. Access and rotating refresh tokens do not.
Only one ChatGPT registration is supported per local browser origin.

If the sign-in code expires, choose **Continue with ChatGPT** again in the
same tab. Airship starts a new authorization with the issued client ID, not
the expired code. If identity verification succeeds without plan access,
Airship remembers the verified registration and that permission is still
needed. It does not request models. Choose **Continue with ChatGPT** to
[review permissions](https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery)
or connect an API key separately. Airship never switches billing automatically.
After an idle tab's access token expires, **Renews on use** means Airship
will try to renew it before sending a request on that same connection.
An explicitly rejected refresh grant requires disconnecting and signing in
again; a temporary service outage does not erase the grant.

The [account catalog](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)
supplies visible model slugs and display names in provider order. Plan requests
use the public Responses endpoint, streaming with storage disabled. Disconnect
before closing the page to revoke the renewable session. If remote revocation
cannot be confirmed, use [ChatGPT settings](https://chatgpt.com/settings/usage).
Closing or reloading loses the local credential; it is not proof of revocation.

## User-owned OpenAI-compatible endpoints

Under **Custom OpenAI-compatible endpoint**, the Providers screen can create
an immutable page-lifetime descriptor from a
name, HTTPS API base URL, optional model-catalog URL, and API-key header format.
The key is held separately in the private connection registry. A failed catalog
read publishes neither a connection nor a provider descriptor. Model selection
is local; the first user turn checks inference access.

The static CSP permits dynamic HTTPS connections for this purpose while keeping
plaintext remote origins, wildcard hosts, and broad WebSocket schemes blocked.
The provider remains responsible for browser CORS support.

## CCS / CLIProxy gateway

Open **Providers → Optional local gateway · CCS / CLIProxy**, below the
custom endpoint, if you already run a trusted
[CLIProxyAPI](https://help.router-for.me/configuration/basic) instance or the
[CCS gateway](https://github.com/kaitranntt/ccs/blob/main/docker/README.md)
on the browser's own device. Bind it to `127.0.0.1:8317`, configure permitted
upstreams, and allow this Airship origin through CORS (GET, POST, OPTIONS;
Authorization and Content-Type). Browser local-network permission may also
be required. There is no background discovery.

Enter a dedicated **gateway API key**, not a provider API key, account token,
or management secret. Confirm forwarding, connect, then choose an advertised
model. For a model that cannot use tools, choose **Text only** before connecting.
This connection sends no tool definitions, rejects images and tool histories,
and refuses returned tool calls. Airship never retries a rejected prompt in
another mode. The browser uses the gateway's
[Bearer header](https://github.com/router-for-me/CLIProxyAPI/blob/main/internal/access/config_access/provider.go)
for [GET /v1/models and POST /v1/chat/completions](https://github.com/router-for-me/CLIProxyAPI/blob/main/internal/api/server_routes.go).
It refuses redirects and never automatically supplies a saved provider key
or OAuth grant. The key leaves page memory on disconnect or reload.

The gateway can read prompts and tool data, select remote upstreams and incur
charges. A model alias is not proof of provider identity, access or encryption.
Configure only services authorized for this use; this path does not sign in to
Claude, Grok or ChatGPT. For ChatGPT plan access use the separate local flow.

## Session contract

Airship records enough data to explain every turn later:

- provider ID;
- connection ID and generation;
- model ID;
- transport boundary.

A session's model can change without forking history. The change is appended as
a session event and affects the next turn only. Prior turns keep their original
provider/model provenance.

## Boundaries and claims

- `provider-tls` means the turn went to a remote provider over TLS.
- `loopback-local` means the turn stayed on the current machine.
- `loopback-proxy` identifies the gateway on this machine. Its upstream may be remote.
- Airship does not elevate any provider to a stronger trust tier through copy or
  UI labels.

## Optional extension role

Most providers work browser-direct. When a browser or host policy blocks a
reviewed request shape, the optional extension may help with reachability. That
changes transport reachability, not provider authorization or trust meaning.
