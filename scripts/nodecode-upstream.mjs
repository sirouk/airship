/**
 * Developer-only, public upstream. Never run fetched Lisp here. The pin is
 * plain reviewable data; only the named portable forms enter the app.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";

const repository = "https://github.com/nodecode-ai/nodecode";
const root = new URL("../src/nodecode/", import.meta.url);
const target = new URL("upstream.json", root);
const [operation = "--check", requested] = process.argv.slice(2);
if (!["--check", "--candidate", "--update"].includes(operation) ||
    (requested && !/^[0-9a-f]{40}$/u.test(requested)) || (operation === "--update" && !requested)) {
  throw new Error("Usage: node scripts/nodecode-upstream.mjs [--check [sha] | --candidate [sha] | --update reviewed-sha]");
}
const revision = requested ?? execFileSync("git", ["ls-remote", repository + ".git", "refs/heads/main"], {
  encoding: "utf8", timeout: 20000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
}).split(/\s/u)[0];
if (!/^[0-9a-f]{40}$/u.test(revision)) throw new Error("Could not resolve the upstream commit.");

const paths = [
  "engine/exec", "engine/turn", "organism/cell-dsl", "organism/cells", "organism/fork", "organism/generation",
  "organism/hook", "organism/knowledge", "organism/made-cells", "organism/provisional", "session/recall",
];
const files = ["LICENSE", "NOTICE", ...paths.flatMap((path) => ["src/" + path + ".lisp", "test/" + path + "-test.lisp"])];
const source = new Map(await Promise.all(files.map(async (path) => {
  const response = await fetch("https://raw.githubusercontent.com/nodecode-ai/nodecode/" + revision + "/" + path,
    { redirect: "error", signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error("Could not load " + path + ": HTTP " + response.status);
  const text = await response.text();
  if (!text || text.length > 2_000_000) throw new Error("Unexpected size for " + path);
  return [path, text];
})));
for (const file of ["LICENSE", "NOTICE"]) {
  if (source.get(file).trimEnd() !== (await readFile(new URL(file, root), "utf8")).trimEnd()) {
    throw new Error("Review changed upstream " + file + " before updating.");
  }
}
const filesSha256 = Object.fromEntries([...source].map(([file, contents]) =>
  [file, createHash("sha256").update(contents).digest("hex")]));
function form(module, name) {
  const file = source.get("src/organism/" + module + ".lisp");
  const marker = "(defun " + name + " ";
  const start = file.indexOf(marker);
  const end = file.indexOf("\n\n", start);
  if (start < 0 || end < 0 || file.indexOf(marker, start + 1) >= 0) throw new Error("Review changed form " + name);
  return file.slice(start, end);
}
function fixture(name) {
  const line = source.get("test/organism/knowledge-test.lisp").split("\n")
    .find((line) => line.includes("(keep-definition-text \"(") && line.includes(" " + name + " "));
  const literal = line?.match(/keep-definition-text ("(?:[^"\\]|\\.)*")/u)?.[1];
  if (!literal) throw new Error("Review changed upstream fixture " + name);
  return JSON.parse(literal);
}
const fork = source.get("src/organism/fork.lisp");
const callShapes = [...source.get("test/organism/provisional-test.lisp").matchAll(
  /\(is (\(not )?\(nlk::takes-every-call-p '(\([^()]*\)) '(\([^()]*\))\)/gu,
)].map(([, not, replacement, original]) => [replacement, original, !not]);
if (callShapes.length !== 11) throw new Error("Review changed lambda-list compatibility fixtures.");
const race = Object.fromEntries(["calls", "least", "seconds", "faster"].map((key) => {
  const field = fork.split("\n").find((line) => line.startsWith("(defparameter ") && line.includes("fork-race-" + key));
  return [key, Number(field?.split(" ")[2])];
}));
if (race.calls !== 20 || race.least !== 8 || race.seconds !== 300 || race.faster !== 0.05) {
  throw new Error("Review upstream fork-race timing and selection bounds.");
}
const ring = source.get("test/organism/made-cells-test.lisp").match(/~%(\(defun mc-ring \(\) :ring\))~%/u)?.[1];
if (!ring) throw new Error("Review upstream multi-file cell fixture.");
const maxForks = Number(fork.match(/\(defparameter \+fork-most\+ (\d+) /u)?.[1]);
const forkWidth = Number(fork.match(/\(defparameter \+fork-width\+ (\d+)\s/u)?.[1]);
const seconds = Number(fork.match(/\("seconds" :integer :default (\d+) /u)?.[1]);
if (maxForks !== 4 || forkWidth !== 4 || seconds !== 900) throw new Error("Review upstream fork bounds before updating.");
const pin = {
  repository, revision, filesSha256, maxForks, forkWidth, seconds, race,
  forms: [form("fork", "fork-turn-from-p"), form("fork", "fork-turn-status"), form("fork", "fork-spread"),
    form("knowledge", "knowledge-form-p"), form("made-cells", "made-cell-name")],
  fixtures: [fixture("kn-double"), fixture("kn-probe"), ring], callShapes,
};
const serialized = JSON.stringify(pin, null, 2) + "\n";
if (operation === "--candidate") {
  process.stdout.write(serialized);
} else if (operation === "--update") {
  await writeFile(target, serialized);
  console.log("Updated Nodecode pin and portable forms. Review diff, run Nodecode tests and requalify the browser adapters.");
} else {
  const current = JSON.parse(await readFile(target, "utf8"));
  if (JSON.stringify(current) !== JSON.stringify(pin)) {
    const drift = files.filter((path) => current.filesSha256[path] !== filesSha256[path]);
    console.error("Upstream differs: " + current.revision + " -> " + revision);
    console.error("Changed tracked files: " + (drift.join(", ") || "none; review other upstream changes"));
    process.exitCode = 1;
  } else console.log("Nodecode " + revision + ": " + files.length + " sources/notices/tests and all portable forms match.");
}
