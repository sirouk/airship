// Keep the live round trip and the two-browser Drive test on the same reply.
export function driveDemoReply(page) {
  return page.locator(".message.assistant").filter({ hasText: "This demo can’t answer questions" }).last();
}

// Only let the opt-in browser exercise folders and objects that this run
// created. A user can still change the setup form or paste a different key.
export function isolateDriveRun(folder, marker) {
  const ids = new Map();
  const parents = new Map([
    ["workspace", "root"], ["root", "workspace"], ["segments", "root"],
    ["object-index-v1", "root"], ["encrypted-segment-v1", "segments"],
  ]);
  const files = "/drive/v3/files";
  const uploads = "/upload" + files;
  let namespace;
  let pending;
  const parentOf = (role) => role === "workspace" ? "root" : ids.get(parents.get(role));
  return async (request, reopen) => {
    // A follow-up request can arrive before Playwright has parsed the last
    // create response. Never authorize by guessing the ID from that request.
    if (pending && !await pending) return false;
    const { pathname, searchParams } = new URL(request.url());
    const method = request.method();
    if (method === "GET" && pathname === files) {
      const query = searchParams.get("q") ?? "";
      const role = /key='airshipRole' and value='([^']+)'/u.exec(query)?.[1];
      const key = /key='airshipNamespace' and value='([a-zA-Z0-9_-]{43})'/u.exec(query)?.[1];
      if (!namespace && !reopen && role === "workspace") namespace = key;
      const parent = parentOf(role);
      return Boolean(namespace && namespace === key && parent && query.startsWith(`'${parent}' in parents and `));
    }
    if (!namespace) return false;
    if (method === "GET" && searchParams.get("alt") === "media") {
      return pathname.startsWith(files + "/") && ids.has("file:" + pathname.slice(files.length + 1));
    }
    const body = request.postDataBuffer();
    if (!body || body.includes(marker)) return false;
    if (method === "PATCH") {
      // The coordinator trashes its own disposable probe segments. It must
      // never target an existing file, the new index, or a folder.
      if (pathname.startsWith(files + "/")) {
        return ids.get("file:" + pathname.slice(files.length + 1)) === "encrypted-segment-v1"
          && body.toString("utf8") === '{"trashed":true}';
      }
      return ids.has("object-index-v1") && pathname === uploads + "/" + ids.get("object-index-v1")
        && searchParams.get("uploadType") === "media" && Boolean(request.headers()["if-match"]);
    }
    if (method !== "POST" || (pathname !== files && pathname !== uploads)) return false;
    const upload = pathname === uploads;
    if (upload && searchParams.get("uploadType") !== "multipart") return false;
    // Our small test only sends multipart uploads; the first part is JSON.
    const metadata = upload ? JSON.parse(body.toString("utf8").split("\r\n", 4)[3]) : request.postDataJSON();
    const role = metadata.appProperties?.airshipRole;
    const segment = role === "encrypted-segment-v1";
    if (!parents.has(role) || metadata.appProperties.airshipNamespace !== namespace
      || metadata.parents?.length !== 1 || !parentOf(role) || metadata.parents[0] !== parentOf(role)
      || upload !== (segment || role === "object-index-v1")
      || (role === "workspace" && metadata.name !== folder)
      || (!segment && (reopen || ids.has(role)))) return false;
    pending = request.response().then(async (response) => {
      if (!response?.ok()) return false;
      const { id } = await response.json();
      if (!/^[A-Za-z0-9_-]{8,256}$/u.test(id ?? "")) return false;
      if (!segment) ids.set(role, id);
      if (upload) ids.set("file:" + id, role);
      return true;
    }).catch(() => false);
    return true;
  };
}
