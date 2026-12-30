# Airship browser-extension bridge

The companion extension is optional. It exists to help with browser-restricted
network paths and a few local acceleration tasks. It is not an Airship backend.

## What the extension may do

1. Relay a reviewed fixed-host request shape that an ordinary page cannot send
   or read directly.
2. Provide an optional ciphertext-only acceleration cache.
3. Provide bounded background helper work for local acceleration tasks.

Only the development build, only for top-level 127.0.0.1 callers on ports
4173 and 8080, can read `https://auth.openai.com/.well-known/jwks.json`.
The page and worker both require the exact URL, GET, no caller headers, no
body and no stream. This supports local ID-token verification because the
public signing document does not authorize browser-origin reads. No OpenAI
authorization code, token or inference data may cross the bridge.
See [local ChatGPT setup](INFERENCE_PROVIDER_REGISTRY.md#local-chatgpt-plan).

Only builds configured with a public GitHub App client ID can relay the
page-initiated [GitHub device flow](BROWSER_GIT.md#github-sign-in-and-repository-picker).
Two exact form POSTs are allowed: `https://github.com/login/device/code` and
`https://github.com/login/oauth/access_token`. The worker pins the client ID
and grant type, rejects extra parameters and passes the response, including
the user token, back to the page without saving it. Repository data goes
directly between the browser page and GitHub's REST API.

## What the extension must not do

- store provider credentials durably;
- become the source of truth for sessions or vault state;
- turn a provider connection into a stronger trust tier;
- acquire a provider OAuth grant or expose a built-in account sign-in flow; or
- manufacture account authorization a provider did not already grant.

## Trust meaning

The extension changes reachability, not trust meaning.

- A remote provider turn remains `provider-tls`.
- A local loopback provider remains `loopback-local`.
- Installing the extension does not create remote attestation or confidential
  execution claims.

## Product rule

Airship must stay useful without the extension. If a provider or browser path
needs the extension, the UI should say so plainly and keep unrelated providers
working.
