import initDcap, { js_get_collateral, js_verify } from "@phala/dcap-qvl-web";
import wasmUrl from "@phala/dcap-qvl-web/dcap-qvl-web_bg.wasm?url";

let initializing: ReturnType<typeof initDcap> | undefined;

export async function verifyDcap(quote: Uint8Array) {
  // Only public collateral is requested from the PCCS. The quote gets
  // verified locally against Intel's trust root, never by the inference API.
  initializing ??= initDcap({ module_or_path: wasmUrl }).catch((error) => {
    initializing = undefined;
    throw error;
  });
  await initializing;
  const collateral = await js_get_collateral("https://pccs.phala.network", quote);
  const result = js_verify(quote, collateral, BigInt(Math.floor(Date.now() / 1000)));
  if (result.status !== "UpToDate") throw new Error("TDX platform not current.");
  return { status: "UpToDate", advisoryIds: result.advisory_ids as string[] };
}
