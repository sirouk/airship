import type { Connect } from "vite";
import { supportsChatGPTPlan } from "../src/inference/providers/chatgpt-callback";

const path = "/auth/chatgpt/keys";
const keySet = "https://auth.openai.com/.well-known/jwks.json";

// The issuer publishes a public key set without browser-readable CORS.
// Fetch it afresh without forwarding any part of the incoming request.
async function signingKeys() {
  const response = await fetch(keySet, {
    redirect: "error", credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(8_000),
  });
  if (response.status !== 200 || !response.body
    || response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    await response.body?.cancel();
    throw new Error();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 128 * 1024) {
      await reader.cancel();
      throw new Error();
    }
    chunks.push(value);
  }
  const { keys } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!Array.isArray(keys) || !keys.length) throw new Error();
  return keys.map(({ kty, kid, use, alg, n, e }) => {
    if (kty !== "RSA" || use !== "sig" || alg !== "RS256" || typeof kid !== "string" || !kid
      || typeof n !== "string" || !/^[A-Za-z0-9_-]+$/u.test(n)
      || typeof e !== "string" || !/^[A-Za-z0-9_-]+$/u.test(e)) throw new Error();
    return { kty, kid, use, alg, n, e };
  });
}

export const chatGPTPlanKeys: Connect.NextHandleFunction = async (request, response, next) => {
  if (!request.url?.startsWith(path)) return next();
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  response.setHeader("X-Content-Type-Options", "nosniff");
  const { headers, socket } = request;
  const origin = "http://" + headers.host;
  if (request.url !== path || request.method !== "GET" || !supportsChatGPTPlan(origin, "/")
    || socket.localAddress !== "127.0.0.1" || socket.remoteAddress !== "127.0.0.1"
    || headers.host !== "127.0.0.1:" + socket.localPort || headers["sec-fetch-site"] !== "same-origin"
    || (headers.origin !== undefined && headers.origin !== origin)
    || headers.authorization || headers.cookie || headers["transfer-encoding"] || headers["content-length"]) {
    response.writeHead(403).end();
    return;
  }
  try {
    const keys = await signingKeys();
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ keys }));
  } catch {
    response.writeHead(502).end();
  }
};
