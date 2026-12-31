# Phala ACI browser client

Apache-2.0, see [LICENSE](LICENSE). This is a build-time dependency of
[Airship's encrypted Phala transport](../../src/inference/providers/phala-e2ee.ts),
not a reference project. The published npm release (0.12.0) lacked the OHTTP v3
entry when imported. Source: [Dstack-TEE/private-ai-gateway at 6a2e0fee6456c8134b7fb2bd7abe64722d97e4e7](https://github.com/Dstack-TEE/private-ai-gateway/tree/6a2e0fee6456c8134b7fb2bd7abe64722d97e4e7/clients/verifier-ts).

Included files are the upstream LICENSE and the transitive TypeScript import
closure of `clients/verifier-ts/src/ohttp.ts`, relative to that `src`:

- `attestation-http.ts`
- `crypto.ts`
- `digest.ts`
- `dstack-event-log.ts`
- `e2ee.ts`
- `errors.ts`
- `ohttp.ts`
- `ohttp/algo.ts`
- `ohttp/client.ts`
- `ohttp/errors.ts`
- `ohttp/wire.ts`
- `receipt.ts`
- `release.ts`
- `report.ts`
- `session.ts`
- `transcript.ts`
- `types.ts`

Airship packages this code locally. The gateway and public collateral service
supply data, never runtime code. The upstream OHTTP, request binding, release
matching and stream validation logic is unchanged. **Airship modified
`report.ts` only**: `verifyQuote` calls the existing [browser DCAP verifier](../../src/inference/providers/intel-tdx.ts)
instead of a second quote library with a global Buffer shim. This accepts
only non-debug v4 Intel TDX TD10 quotes with a current (`UpToDate`) TCB, has
no custom collateral endpoint, and checks all 64 bytes of the report-data
slot, including the 32-byte zero padding. The pinned gateway measurements are
separate from this source pin. No GPU or upstream inference identity is proven
by a gateway check.

For updates, compare the import closure and file contents with one reviewed
upstream commit, retain its license, and reapply or retire the documented
adapter. Replace this directory with the published `@phala/aci-verifier/ohttp`
entry when it ships the required browser support and can enforce the same
policy. Re-run the adapter tests, live public-catalog check and release gates
before switching.
