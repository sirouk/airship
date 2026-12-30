# Deploying Airship

Airship is a static application. Deployment means serving the built files with
the right headers and base path, not running an app server.

## Basic local flows

From the repository root:

```sh
npm ci
npm run build
npm run preview
# open http://127.0.0.1:4173
```

For the reproducible local Docker+Caddy path, use the checked-in helpers:

```sh
./deploy.sh
./deploy.sh --verify
```

## Deployment rules

1. **Treat Airship as static.** Serve `dist/` from a static host, CDN, or file
   server with SPA fallback for deep links.
2. **Keep the browser security headers.** CSP, cross-origin isolation, cache
   rules, and service-worker scope are part of the product boundary.
3. **Pass public values at build time.** Vite inlines its public inputs while
   building the bundle.
4. **Do not depend on provider-specific deployment ceremony.** The simplified
   product contract is provider-neutral. Transitional provider-specific build
   args in root deployment templates should not be the basis of new docs or new
   operational policy.

The Prime JavaScript kernel is the one scoped CSP exception. Its content-hashed
worker response must receive the exact worker policy from the built `_headers`,
Caddy's disjoint matcher, or the controlling service worker. Do not append that
policy beside the page policy: browsers enforce both, so the page policy would
still block the REPL. Do not add `unsafe-eval` to the document policy. A
production build waits for a navigation controlled by its matching service
worker before rendering the app, including on a headerless host. Serve the
complete build, including `sw.js` and `release-manifest.json`, over HTTPS or
loopback. The browser needs service workers and session storage to confirm
the protected reload. The kernel preflight separately refuses to start an
unrestricted worker.

## Values you should expect to configure

- `AIRSHIP_PUBLIC_BASE_PATH`
- `VITE_GOOGLE_CLIENT_ID` when enabling Drive
- Caddy or host-specific listener/domain values

Airship is never told its own origin. Google Identity Services authorizes the
origin the page is served from, so the only place a deployment origin has to be
written down is the client ID's Authorized JavaScript origins list.

See the root `Dockerfile`, `docker-compose.yaml`, `.env.sample`, and
`deploy.sh` for the exact repository templates currently shipped.

## What the base path reaches, and what it does not

`AIRSHIP_PUBLIC_BASE_PATH` is inlined into the bundle, so every URL the browser
asks for carries it, and the files have to be laid down at the matching place:
`/srv<base>` in the image, `<base>` in the Pages artifact. Two things also have
to carry it, and one of them cannot:

- The Caddyfile's matchers do. Each is written `{$AIRSHIP_PUBLIC_BASE_PATH:/}…`,
  and `caddy-entrypoint.sh` supplies the trailing slash Caddy will not.
- `public/_headers` does not, except for the Prime kernel worker rule, which is
  written as a leading splat for that reason. `/assets/*`, `/sw.js`,
  `/release-manifest.json` and `/semantic-pack/v1/*` are anchored at the origin
  root and match nothing on a subpath deployment. On Netlify or Cloudflare
  Pages, a subpath site keeps its security headers — those come from `/*` — and
  silently loses its cache lifetimes and its `Service-Worker-Allowed` scope.
  Add base-prefixed copies of those four rules before deploying to a subpath on
  a host that reads this format. GitHub Pages and Caddy never read it.

## Checking a fork's build size

The Pages workflow normally derives `/<repo>/` from the repository name.
Vite inlines that base path and the optional public Google client ID. Both
can change the entry script's raw and compressed sizes, so there is no
fixed allowance in characters.

Run `npm run build` with the deployment's actual base path and client ID
before publishing. Compare the result with the [startup ceilings](RELEASE_GATE.md#executable-asset-ceilings).
For the six reference configurations, `node scripts/release-gate.mjs --measure-variants`
prints the measurements without replacing `dist`. Those reference builds use
synthetic IDs; they do not certify a fork's own configuration.

## What a deployment must not add

- an Airship plaintext session backend;
- a credential broker that silently changes the trust model; or
- provider routing that makes one provider more privileged than the others.
