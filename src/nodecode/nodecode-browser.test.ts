import { describe, expect, it, vi } from "vitest";
import type { InferenceEvent, InferenceRequest, InferenceTransport, JsonValue } from "../core/contracts";
import { EventJournal } from "../core/journal";
import { MemoryJournalBackend } from "../core/memory-journal";
import { composeAirshipOperatingPrompt } from "../core/operating-charter";
import { auditSessionHistory } from "../core/session-audit";
import { createSessionManifest } from "../core/session-manifest";
import { runTurn, sessionRuntimeKind } from "../load-agent-runtime";
import { allowAllForTests } from "../tools/registry";
import { createWorkspaceToolRegistry } from "../tools/workspace-tools";
import { MemoryWorkspace } from "../workspace/memory";
import upstream from "./upstream.json";
import { BrowserLayer } from "./lisp";
import { choose } from "./race";
import { nodecodeToolDefinitions } from "./tool-surface";

async function fixture() {
  const workspace = new MemoryWorkspace();
  const journal = new EventJournal(new MemoryJournalBackend());
  const tools = createWorkspaceToolRegistry(workspace);
  const definitions = nodecodeToolDefinitions({ workspace, airship: tools });
  const systemPrompt = composeAirshipOperatingPrompt("Act as the data editor.", [], definitions);
  const manifest = await createSessionManifest({
    model: "local-test", providerId: "scripted", tools: definitions, systemPrompt, securityPosture: "local", workspaceId: "memory://test",
  });
  const session = await journal.createSession("Browser Lisp", manifest);
  const requests: InferenceRequest[] = [];
  const calls: JsonValue[] = [];
  const childCalls: JsonValue[] = [];
  const transport: InferenceTransport = {
    id: "scripted", posture: "local",
    async *stream(request) {
      requests.push(request);
      const args = (request.sessionId === session.id ? calls : childCalls).shift();
      if (args) {
        yield { type: "tool-call", call: { name: "eval", id: "eval-" + requests.length, arguments: args } };
        yield { type: "completed", finishReason: "tool-calls" };
      } else {
        yield { type: "text-delta", text: request.sessionId === session.id ? "OK" : "child replied: " + request.messages.at(-1)?.content };
        yield { type: "completed", finishReason: "stop" };
      }
    },
  };
  const options = {
    journal, tools, workspace, sessionId: session.id, transport, signal: new AbortController().signal,
    approvalPolicy: allowAllForTests, content: "Count the wombats.",
  };
  const result = () => requests.at(-1)?.messages.at(-1)?.content;
  const evaluate = async (form: string) => {
    calls.push({ form });
    await runTurn(options);
    return result()!;
  };
  return { calls, childCalls, requests, options, result, evaluate };
}

describe("Nodecode browser edition", () => {
  it("applies all upstream provisional-test keyword and argument compatibility fixtures", () => {
    expect(upstream.callShapes).toHaveLength(11);
    for (const [replacement, original, allowed] of upstream.callShapes) {
      const layer = new BrowserLayer();
      layer.restore("(defun sample " + original + " 1)");
      const run = () => layer.version("sample", "fork-1/sample", "(defun fork-1/sample " + replacement + " 2)");
      if (allowed) expect(run).not.toThrow();
      else expect(run).toThrow("does not take every existing call");
    }
  });

  it("binds defaults, supplied flags, rest, keyword aliases and aux lexically in kept and local functions", async () => {
    const { evaluate } = await fixture();
    const def = "(defun parts (x &optional (y (1+ x) yp) &rest values &key ((:size n) (* 2 y) np) &aux (z (1+ n))) (list y yp values n np z))";
    expect(await evaluate(def)).toBe("parts");
    expect(await evaluate("(parts 3)")).toBe("[4,null,null,8,null,9]");
    expect(await evaluate("(parts 3 0 :size 10 :size 20)")).toBe('[0,true,[":size",10,":size",20],10,true,11]');
    expect(await evaluate("(parts 3 1 :bad 1)")).toContain("Unknown keyword");
    expect(await evaluate("(parts 3 1 :size)")).toContain("in pairs");
    expect(await evaluate("(parts 3 1 :bad 1 :allow-other-keys t)")).toContain(",2,null,3]");
    expect(await evaluate("(let ((n 7)) (funcall (lambda (&optional (x n)) (* 2 x))))")).toBe("14");
    expect(await evaluate("(labels ((s (x &rest xs) (if xs (+ x (apply #'s xs)) x))) (s 2 3 5))")).toBe("10");
    expect(await evaluate("(flet ((f (&key x &allow-other-keys) x)) (f :x 4 :extra t))")).toBe("4");
    for (const args of ["&optional &optional", "a &rest", "&key k &optional c", "&key ((:foo x)) ((:foo y))", "a &aux a"]) {
      expect(await evaluate("(defun invalid (" + args + ") t)")).toContain("ERROR");
    }
    expect(await evaluate("(definition-text 'invalid)")).toBe("NIL");
  });

  it("refuses a passing but narrower challenger and keeps the original call contract through a held replacement", async () => {
    const { evaluate, childCalls } = await fixture();
    const fork = "(fork \"Adjust\" :keep 'adjust :check '(= (adjust 3) 6))";
    await evaluate("(defun adjust (x &key (factor 3)) (* x factor))");
    childCalls.push({ form: "(defun fork-1/adjust (x) (* x 2))" });
    expect(JSON.parse(await evaluate(fork)).race).toMatchObject({ winner: null,
      versions: [{ out: expect.stringContaining("does not take every existing call") }] });
    childCalls.push({ form: "(defun fork-1/adjust (x &key (factor 2) (offset 0)) (+ offset (* x factor)))" });
    expect(JSON.parse(await evaluate(fork)).race.winner).toBe("fork 1");
    expect(await evaluate("(adjust 4 :factor 5)")).toBe("20");
    expect(await evaluate("(adjust 4 :offset 2)")).toBe("10");
    expect(await evaluate("(revert 'adjust) (adjust 4)")).toBe("adjust\n12");
  });

  it("runs upstream knowledge-test function forms, keeps definitions, and never replays completed effects", async () => {
    const { calls, requests, options, result } = await fixture();
    const writes = vi.spyOn(options.workspace, "write");
    // nodecode-ai/nodecode test/organism/knowledge-test.lisp
    calls.push({ form: upstream.fixtures[0] + ' (write-file "/workspace/data" ($ "text")) (kn-double 21)', strings: { text: "a\nb" } });
    await runTurn(options);
    expect(requests[0]!.systemPrompt).toContain("Nodecode browser edition");
    expect(requests[0]!.systemPrompt).toContain("Act as the data editor.");
    expect(result()).toContain("42");
    expect((await options.workspace.read("/workspace/data"))?.content).toBe("a\nb");
    calls.push({ form: '(edit "/workspace/data" "b" "c") (kn-double 7)' });
    await runTurn(options);
    expect(result()).toContain("14");
    expect(writes).toHaveBeenCalledTimes(2);
    expect((await options.workspace.read("/workspace/data"))?.content).toBe("a\nc");
    const events = await options.journal.readEvents(options.sessionId);
    expect(sessionRuntimeKind(events)).toBe("nodecode");
    expect(events.filter((event) => event.type === "nodecode.session.runtime.selected")).toHaveLength(1);
    expect(events.some((event) => event.type.startsWith("prime."))).toBe(false);
    const session = (await options.journal.getSession(options.sessionId))!;
    expect((await auditSessionHistory({ session, events })).findings).toEqual([]);
  });

  it("reviews each inner operation independently of eval approval", async () => {
    const { calls, options, result } = await fixture();
    const reviews: string[] = [];
    calls.push({ form: '(write-file "/workspace/data" "no")' });
    await runTurn({ ...options, approvalPolicy: {
      ...allowAllForTests,
      async review(tool) { reviews.push(tool.name); return tool.effect === "write" ? "deny" : "allow"; },
    } });
    expect(reviews).toEqual(["eval", "write_file"]);
    expect(result()).toContain("Permission denied");
    expect(await options.workspace.read("/workspace/data")).toBeUndefined();
  });

  it("uses the upstream recall-log and recall-entry shapes without returning hidden events", async () => {
    const { calls, options, result } = await fixture();
    await runTurn(options);
    const history = await options.journal.readEvents(options.sessionId);
    const seq = history.find((e) => e.type === "turn.requested")!.sequence;
    calls.push({ form: '(recall-log :match "wombat" :limit 1 :clip 12 :before ' + (seq + 1) + ')' });
    await runTurn({ ...options, content: "Recall it." });
    expect(JSON.parse(result()!)).toMatchObject([{ seq, role: "user", text: "Count the w…" }]);
    calls.push({ form: "(recall-entry " + seq + ")" });
    await runTurn(options);
    expect(JSON.parse(result()!).text).toBe(options.content);
    calls.push({ form: "(recall-entry 1)" });
    await runTurn(options);
    expect(result()).toBe("NIL");
  });

  it("enters made cells, keeps written source live across turns, and drops removed or trial definitions", async () => {
    const { calls, options, result } = await fixture();
    const path = "/workspace/nodecode/cells/math/math.lisp";
    const run = async (form: string) => {
      calls.push({ form });
      await runTurn(options);
      return result()!;
    };
    expect(await run('(new-cell "math" :description "Arithmetic") (current-cell)')).toContain("math");
    expect(await run('(defun scratch () 10) (scratch)')).toContain("live trial, not kept");
    expect(await run("(scratch)")).toContain("Unknown Lisp verb");
    expect(await run('(write-file "' + path + '" "(defun triple (x) (* 3 x))") (triple 14)')).toContain("42");
    expect(JSON.parse(await run("(cells)"))).toMatchObject([{ name: "math", enabled: true, generation: 2, definitions: ["triple"] }]);
    expect(await run('(edit "' + path + '" "triple" "times-three") (times-three 7)')).toContain("21");
    expect(await run("(triple 1)")).toContain("Unknown Lisp verb");
    expect(await run('(park-cell "math") (times-three 4)')).toContain("Unknown Lisp verb");
    expect(await run('(unpark-cell "math") (times-three 4)')).toContain("12");
    expect(await run('(enter-cell "math") (leave-cell) (current-cell)')).toMatch(/NIL$/u);
    const events = await options.journal.readEvents(options.sessionId);
    const session = (await options.journal.getSession(options.sessionId))!;
    expect((await auditSessionHistory({ session, events })).findings).toEqual([]);
  });

  it("loads edited source transactionally, refuses collisions and never overwrites an editor change", async () => {
    const { calls, options, result } = await fixture();
    const path = "/workspace/nodecode/cells/clock/clock.lisp";
    const run = async (form: string) => {
      calls.push({ form });
      await runTurn(options);
      return result()!;
    };
    await run('(defun protected () 9) (new-cell "clock") (write-file "' + path + '" "(defun tick () 1)")');
    expect(await run('(write-file "' + path + '" "(defun protected () 2)")')).toContain("already belongs");
    expect(await run('(write-file "' + path + '" "(sh 2)")')).toContain("Expected (defun");
    expect((await options.workspace.read(path))?.content).toBe("(defun tick () 1)");
    await options.workspace.write(path, "(defun tick () 42)");
    expect(await run('(edit "' + path + '" "1" "2")')).toContain("changed in the workspace");
    expect(await run("(tick)")).toBe("1");
    expect(await run('(load-source "' + path + '") (tick)')).toContain("42");
    expect(await run('(new-cell "memory")')).toContain("memory names");
  });

  it("executes upstream bell/ring.lisp across files, parks the whole cell, and stages reloads before activation", async () => {
    const { evaluate, options } = await fixture();
    const base = "/workspace/nodecode/cells/bell/";
    const ring = base + "ring.lisp";
    await evaluate('(new-cell "bell")');
    await evaluate('(write-file "' + base + 'bell.lisp" "(defun bell () (mc-ring))")');
    expect(await evaluate('(write-file "' + ring + '" "' + upstream.fixtures[2] + '") (bell)')).toContain(":ring");
    expect(await evaluate("(bell)")).toBe(":ring");
    expect(await evaluate('(generation-source 3 "' + ring + '")')).toBe(upstream.fixtures[2]);
    expect(JSON.parse(await evaluate("(cells)"))[0].files).toEqual([base + "bell.lisp", ring]);
    expect(await evaluate('(write-file "' + ring + '" "(defun bell () :bad)")')).toContain("Duplicate cell definition");
    expect((await options.workspace.read(ring))?.content).toBe(upstream.fixtures[2]);
    expect(await evaluate('(edit "' + ring + '" ":ring" ":ringing") (bell)')).toContain(":ringing");
    await options.workspace.write(ring, "(defun mc-ring () :outside)");
    expect(await evaluate('(edit "' + ring + '" ":ringing" ":bad")')).toContain("changed in the workspace");
    const extra = base + "extra.lisp";
    await options.workspace.write(extra, "(write-file 1 2)");
    expect(await evaluate('(load-source "' + ring + '")')).toContain("Expected (defun");
    expect(await evaluate("(bell)")).toBe(":ringing");
    await options.workspace.write(extra, "(defun chime () (bell))");
    await options.workspace.write(base + "sub/other.lisp", "(defun chime () :wrong)");
    expect(await evaluate('(load-source "' + ring + '") (chime)')).toContain(":outside");
    expect(await evaluate('(park-cell "bell") (mc-ring)')).toContain("Unknown Lisp verb");
    await options.workspace.remove(extra);
    expect(await evaluate('(unpark-cell "bell") (bell)')).toContain(":outside");
    expect(await evaluate("(chime)")).toContain("Unknown Lisp verb");
  });

  it("autoloads only a qualified cell; hook, manual and commands replay, stop and restart together", async () => {
    const { evaluate, options } = await fixture();
    const path = "/workspace/nodecode/cells/bell/bell.lisp";
    const source = `(define-cell bell (:section ("bell"))
      (:command "chime" #'ring :description "Chime")
      (:command "demo" #'identity :description "the demo command" :argument-hint "args")
      (:help :bell "Bell" "Play a chime.")
      (:hook 'ring (lambda (next n) (+ 2 (funcall next n)))))`;
    await options.workspace.write(path, source);
    await options.workspace.write(path.replace("bell.lisp", "ring.lisp"), "(defun ring (x) (* 4 x))");
    const reads = vi.spyOn(options.workspace, "read");
    expect(await evaluate('(command "chime" 10)')).toContain("No active command");
    expect(reads).not.toHaveBeenCalled();
    expect(await evaluate('(command "bell/chime" 10)')).toBe("42");
    reads.mockClear();
    expect(await evaluate('(list (ring 3) (current-cell) (help :bell) (command "demo" "ok"))')).toBe('[14,null,"Play a chime.","ok"]');
    expect(JSON.parse(await evaluate("(commands)"))).toMatchObject([{ cell: "bell", name: "chime", description: "Chime" }, { name: "demo" }]);
    expect(JSON.parse(await evaluate("(cells)"))[0]).toMatchObject({ hooks: ["ring"], topics: [":bell"] });
    expect(await evaluate('(park-cell "bell") (commands)')).toBe("bell\n[]");
    expect(await evaluate('(command "bell/chime" 10)')).toContain("No active command");
    expect(reads).not.toHaveBeenCalled();
    await evaluate('(unpark-cell "bell") (enter-cell "bell")');
    expect(await evaluate('(command "chime" 11)')).toBe("46");
    expect(await evaluate('(write-file "' + path + '" "(define-cell bell (:section (\\"bell\\")))")')).toContain("Wrote");
    expect(await evaluate("(list (commands) (ring 3))")).toBe("[[],12]");
    await evaluate("(restore-generation 1 :loaded-only t)");
    expect(await evaluate('(command "chime" 3)')).toBe("14");
  });

  it("rejects partial declarations before a write and rechecks effects on each command invocation", async () => {
    const { evaluate, options, calls, result } = await fixture();
    const path = "/workspace/nodecode/cells/test/test.lisp";
    const source = `(define-cell test (:section ("test"))
      (:command "save" (lambda (value) (write-file "/workspace/result" value))))`;
    await options.workspace.write(path, source);
    const reviews: string[] = [];
    const run = async (form: string, denied: string) => {
      calls.push({ form });
      await runTurn({ ...options, approvalPolicy: {
        async review(tool) { reviews.push(tool.name); return tool.name === denied ? "deny" : "allow"; },
      } });
      return result()!;
    };
    expect(await run('(command "test/save" "a")', "read_file")).toContain("Permission denied");
    expect(await evaluate("(commands)")).toBe("[]");
    expect(await run('(command "test/save" "b")', "write_file")).toContain("Permission denied");
    expect(reviews).toEqual(["eval", "list_files", "read_file", "eval", "list_files", "read_file", "write_file"]);
    expect(await options.workspace.read("/workspace/result")).toBeUndefined();
    for (const invalid of [
      '(define-cell test (:command "sample" (lambda () 1)))',
      '(define-cell other (:section ("test")))',
      '(define-cell test (:section ("test")) (:hook \'write-file (lambda (next x) x)))',
      '(define-cell test (:section ("test")) (:command "new" #\'identity) (:start (lambda () 0)))',
    ]) {
      expect(await evaluate('(write-file "' + path + '" ' + JSON.stringify(invalid) + ')')).toContain("ERROR");
      expect((await options.workspace.read(path))?.content).toBe(source);
    }
    expect(await evaluate('(command "new" 3)')).toContain("No active command");
    await evaluate('(command "save" "ok")');
    expect((await options.workspace.read("/workspace/result"))?.content).toBe("ok");
  });

  it("previews and restores a sealed layer as an append-only checkpoint, then forks either side of it", async () => {
    const { evaluate, options, childCalls } = await fixture();
    await evaluate("(defun version () 1)");
    await evaluate("(defun version () 2) (defun later () 7)");
    const events = await options.journal.readEvents(options.sessionId);
    const before = events.filter((event) => event.type === "turn.requested").at(-1)!.turnId;
    expect(JSON.parse(await evaluate("(restore-plan 1)"))).toMatchObject({
      generation: 1, changes: ["removed definition later", "definition version"], writes: [], refusal: null,
    });
    expect(await evaluate("(version)")).toBe("2");
    expect(await evaluate("(progn (restore-generation 1))")).toContain("only form");
    expect(await evaluate("(restore-generation 1) (version)")).toContain("only form");
    expect(JSON.parse(await evaluate("(restore-generation 1)")).generation).toBe(1);
    expect(await evaluate("(version) (later)")).toContain("1\nERROR in form 2 of 2: Unknown Lisp verb: later");
    expect(JSON.parse(await evaluate("(generations :newest 1)"))).toMatchObject([{ number: 3, current: true }]);
    childCalls.push({ form: "(version)" });
    expect(JSON.parse(await evaluate('(fork "Earlier" :from "' + before + '")'))[0].answer).toBe("child replied: 2");
    childCalls.push({ form: "(version) (restore-generation 1)" });
    expect(JSON.parse(await evaluate('(fork "Current")'))[0].answer).toContain("1\nERROR in form 2 of 2: Run restore-generation");
    childCalls.push({ form: "(restore-generation 1)" });
    expect(JSON.parse(await evaluate('(fork "Cannot rewind a child")'))[0].answer).toContain("cannot restore an inherited");
    const final = await options.journal.readEvents(options.sessionId);
    expect(final.slice(0, events.length)).toEqual(events);
    const session = (await options.journal.getSession(options.sessionId))!;
    expect((await auditSessionHistory({ session, events: final })).findings).toEqual([]);
  });

  it("refuses partial or stale recovery, honors write denial, and never replays a committed restore", async () => {
    const { evaluate, options, calls, result } = await fixture();
    const base = "/workspace/nodecode/cells/bell/";
    const main = base + "bell.lisp";
    const ring = base + "ring.lisp";
    await evaluate('(new-cell "bell")');
    await evaluate('(write-file "' + main + '" "(defun bell () (mc-ring))")');
    await evaluate('(write-file "' + ring + '" "(defun mc-ring () 7)")');
    await evaluate('(edit "' + ring + '" "7" "8")');
    const writes = vi.spyOn(options.workspace, "write");
    expect(JSON.parse(await evaluate("(restore-plan 3)"))).toMatchObject({ writes: [ring], refusal: null });
    calls.push({ form: "(restore-generation 3)" });
    await runTurn({ ...options, approvalPolicy: {
      ...allowAllForTests,
      async review(tool) { return tool.name === "write_file" ? "deny" : "allow"; },
    } });
    expect(result()).toContain("Permission denied for write_file");
    expect(writes).not.toHaveBeenCalled();
    expect(await evaluate("(bell)")).toBe("8");
    expect(JSON.parse(await evaluate("(restore-generation 3)")).writes).toEqual([ring]);
    expect(await evaluate("(bell)")).toBe("7");
    expect(writes).toHaveBeenCalledTimes(1);
    await options.workspace.write(ring, "(defun mc-ring () 9)");
    expect(await evaluate("(restore-generation 4)")).toContain("changed in the workspace");
    expect(await evaluate("(bell)")).toBe("7");
    await evaluate('(load-source "' + ring + '")');
    await evaluate('(edit "' + main + '" "(mc-ring)" "(1+ (mc-ring))")');
    writes.mockClear();
    expect(await evaluate("(restore-generation 3)")).toContain("Several source files differ");
    expect(await evaluate("(bell)")).toBe("10");
    expect(JSON.parse(await evaluate("(restore-generation 3 :loaded-only t)")).writes).toEqual([]);
    expect(await evaluate("(bell)")).toBe("7");
    expect(writes).not.toHaveBeenCalled();
    expect((await options.workspace.read(ring))?.content).toBe("(defun mc-ring () 9)");
  });

  it("bisects saved cell source across turns and uses checked, approved writes to recover it", async () => {
    const { calls, options, result } = await fixture();
    const path = "/workspace/nodecode/cells/math/math.lisp";
    const run = async (form: string) => {
      calls.push({ form });
      await runTurn(options);
      return result()!;
    };
    await run('(new-cell "math")');
    await run('(write-file "' + path + '" "(defun triple (x) (* 3 x))")');
    await run('(defun triple (x) 0) (triple 14)');
    await run('(write-file "' + path + '" "(defun triple (x) (* 3 x))")');
    await run('(edit "' + path + '" "3 x" "4 x")');
    expect(JSON.parse(await run("(generations :newest 2)"))).toMatchObject([
      { number: 3, current: true, changes: ["cell math"] }, { number: 2, current: false },
    ]);
    const reads = vi.spyOn(options.workspace, "read");
    const writes = vi.spyOn(options.workspace, "write");
    expect(JSON.parse(await run("(fork :from '(3 2) :check '(= (triple 14) 42))"))).toMatchObject({
      bisect: { verdict: "found", good: 2, bad: 3, changes: ["cell math"], again: [{ score: 1 }, { score: 0 }] },
    });
    expect(await run("(triple 14)")).toBe("56");
    expect(await run('(generation-source 2 "math")')).toBe("(defun triple (x) (* 3 x))");
    expect(writes).not.toHaveBeenCalled();
    expect(reads).not.toHaveBeenCalled();
    expect(await options.journal.listSessions()).toHaveLength(1);
    const restore = '(write-file "' + path + '" (generation-source 2 "math")) (triple 14)';
    expect(await run(restore)).toContain("42");
    expect((await options.workspace.read(path))?.content).toBe("(defun triple (x) (* 3 x))");
    await options.workspace.write(path, "(defun triple (x) 99)");
    expect(await run(restore)).toContain("changed in the workspace");
    expect((await options.workspace.read(path))?.content).toBe("(defun triple (x) 99)");
  });

  it("keeps probes isolated even when calls are nested inside a saved function", async () => {
    const { calls, options, result } = await fixture();
    const run = async (form: string) => {
      calls.push({ form });
      await runTurn(options);
      return result()!;
    };
    await run('(defun effect () (write-file "/workspace/no" "bad")) (defun label () "alpha")');
    await run('(defun label () "beta") (/ 1 0)');
    expect(JSON.parse(await run("(fork :from 1 :check '(effect))")).bisect).toMatchObject({
      verdict: "unanswered", tested: [{ score: null }, { score: null }],
    });
    expect(await run("(fork :from 1 :check (effect))")).toContain("quoted Lisp");
    expect(await run('(fork :from 1 :check "exit 0")')).toContain("quoted Lisp");
    expect(await run("(fork :from 2 :check t)")).toContain("at least two");
    expect(await run("(fork :from '(1 2 3) :check t)")).toContain("Expected :from");
    expect(await run("(fork :from 1)")).toContain("judged by a :check");
    expect(await run("(fork :check t)")).toContain(":check judges");
    expect(await run("(generation-source 1 'label)")).toBe('(defun label () "alpha")');
    expect(await run("(getf (getf (fork :from 1 :check '(string= (label) \"alpha\")) :bisect) :bad)")).toBe("2");
    expect(await run("(eq :found (getf (getf (fork :from 1 :check '(string= (label) \"alpha\")) :bisect) :verdict))")).toBe("true");
    expect(await options.workspace.read("/workspace/no")).toBeUndefined();
    expect(await options.journal.listSessions()).toHaveLength(1);
  });

  it("makes joined answers usable in Lisp and sends confirmed boundaries to an approved worker", async () => {
    const { calls, options, result } = await fixture();
    const run = async (form: string) => {
      calls.push({ form });
      await runTurn(options);
      return result()!;
    };
    await run("(defun tick () 1)");
    await run("(defun tick () 2)");
    const joined = JSON.parse(await run("(fork \"Investigate\" :from 1 :check '(= (tick) 1))"));
    expect(joined.bisect.verdict).toBe("found");
    expect(joined.forks[0].answer).toContain("Passed at generation 1 and failed by 2");
    expect(JSON.parse(await run('(loop for worker in (fork "A" "B") collect (getf worker :answer))')))
      .toEqual(["child replied: A", "child replied: B"]);
  });

  it("joins bounded journaled forks in the requested order", async () => {
    const { calls, requests, options, result } = await fixture();
    calls.push({ form: '(fork "Scout" "Challenger")' });
    await runTurn(options);
    const answers = JSON.parse(result()!);
    expect(answers).toMatchObject([{ answer: "child replied: Scout", ran: [] }, { answer: "child replied: Challenger", ran: [] }]);
    for (const { session } of answers) {
      const events = await options.journal.readEvents(session);
      const child = (await options.journal.getSession(session))!;
      expect(sessionRuntimeKind(events)).toBe("nodecode");
      expect(child.manifest.lineage?.sourceSessionId).toBe(options.sessionId);
      expect((await auditSessionHistory({ session: child, events })).findings).toEqual([]);
      const messages = requests.find((request) => request.sessionId === session)!.messages;
      expect(messages[0]).toMatchObject({ role: "user", content: options.content });
      expect(messages.some((message) => message.role === "tool" && message.content.includes("Interrupted"))).toBe(true);
    }
  });

  it("holds a sole passing evaluated rival over a failing function and replays and reverts without replacing the generation", async () => {
    const { evaluate, childCalls, options } = await fixture();
    await evaluate("(defun scale (x) (+ 2 x))");
    childCalls.push({ form: '(defun fork-1/scale (x) (if (= x 0) 0 (+ 3 (fork-1/scale (- x 1)))))' });
    const run = '(fork "Fix scale" :keep \'scale :check \'(= (scale 3) 9))';
    const { race, forks } = JSON.parse(await evaluate(run));
    expect(race).toMatchObject({ keep: "scale", standing: { passed: false, calls: null }, winner: "fork 1",
      versions: [{ passed: true, source: forks[0].session, "median-us": null }] });
    expect((await options.journal.getSession(forks[0].session))!.manifest.lineage?.sourceSessionId).toBe(options.sessionId);
    expect(await evaluate("(scale 7)")).toBe("21");
    expect(await evaluate("(held-definitions)")).toContain("scale");
    expect(await evaluate("(generation-source 1 'scale)")).toBe("(defun scale (x) (+ 2 x))");
    expect(await evaluate("(restore-generation 1)")).toContain("Revert held");
    expect(await evaluate(run)).toContain("is held");
    expect(await evaluate("(revert 'scale)")).toBe("scale");
    expect(await evaluate("(scale 7)")).toBe("9");
    expect(await evaluate("(held-definitions)")).toBe("[]");
    expect(await evaluate("(fork-1/scale 3)")).toContain("Unknown Lisp verb");
    childCalls.push({ form: "(defun fork-1/scale (x) (* x 3))" });
    expect(JSON.parse(await evaluate(run)).race.winner).toBe("fork 1");
    await evaluate("(revert 'scale) (defun scale (x) (* x 4))");
    expect(await evaluate("(scale 5)")).toBe("20");
  });

  it("does not promote failed, denied, effectful or wrong-arity candidates, or invent live timing", async () => {
    const { evaluate, childCalls, calls, options, result } = await fixture();
    const writes = vi.spyOn(options.workspace, "write");
    const run = '(fork "Fix scale" :keep \'scale :check \'(= (scale 3) 9))';
    await evaluate("(defun scale (x) (+ 2 x))");
    for (const form of [
      '(defun fork-1/scale (x) (* x 3)) (write-file "/workspace/bad" "no")',
      '(defun fork-1/scale (x) (if (= x 3) 9 (write-file "/workspace/bad" "no")))',
      '(defun fork-1/scale (x y) 9)', '(defun fork-1/scale (x) (* x 3)) (unknown)',
      '(defun fork-1/scale (x) (* x 4))', '"(defun fork-1/scale (x) 9)"',
    ]) {
      childCalls.push({ form });
      expect(JSON.parse(await evaluate(run)).race).toMatchObject({ winner: null, versions: [{ passed: false }] });
    }
    // A parser error becomes tool.failed, not an eval result. It must also
    // invalidate a proposal made earlier in the same worker turn.
    childCalls.push({ form: "(defun fork-1/scale (x) 9)" }, { form: "(unclosed" });
    expect(JSON.parse(await evaluate(run)).race).toMatchObject({ winner: null, versions: [{ passed: false }] });
    childCalls.push({ form: "(defun fork-1/scale (x) 9)" });
    calls.push({ form: run });
    await runTurn({ ...options, approvalPolicy: {
      async review(_tool, _args, context) { return context.sessionId === options.sessionId ? "allow" : "deny"; },
    } });
    expect(JSON.parse(result()!).race.winner).toBeNull();
    expect(await evaluate("(scale 3)")).toBe("5");
    await evaluate("(defun scale (x) (* x 3))");
    childCalls.push({ form: "(defun fork-1/scale (x) 9)" });
    expect(JSON.parse(await evaluate(run)).race).toMatchObject({ winner: null, standing: { passed: true }, versions: [{ passed: true }] });
    expect(await evaluate("(scale 4)")).toBe("12");
    expect(writes).not.toHaveBeenCalled();
  });

  it("denies direct rival tools and chooses the first healthy passer when there are no calls to time", async () => {
    const { evaluate, calls, options, result } = await fixture();
    await evaluate("(defun scale (x) (* x 2))");
    const writes = vi.spyOn(options.workspace, "write");
    let attemptWrite = true;
    const transport: InferenceTransport = {
      ...options.transport,
      async *stream(request, signal): AsyncGenerator<InferenceEvent> {
        if (request.sessionId === options.sessionId) {
          yield* options.transport.stream(request, signal);
          return;
        }
        const last = request.messages.at(-1)!;
        if (last.role === "user") {
          const key = last.content.includes("fork-2/scale") ? "fork-2/scale" : "fork-1/scale";
          yield { type: "tool-call", call: { id: "candidate", name: "eval", arguments: { form: "(defun " + key + " (x) (* 3 x))" } } };
          if (attemptWrite) yield { type: "tool-call", call: { id: "direct", name: "write_file", arguments: { path: "/workspace/bad", content: "no" } } };
          yield { type: "completed", finishReason: "tool-calls" };
        } else {
          yield { type: "text-delta", text: "Proposed." };
          yield { type: "completed", finishReason: "stop" };
        }
      },
    };
    calls.push({ form: '(fork "Fix scale" :keep \'scale :check \'(= (scale 3) 9))' });
    await runTurn({ ...options, transport });
    expect(JSON.parse(result()!).race).toMatchObject({ winner: null, versions: [{ passed: false }] });
    expect(writes).not.toHaveBeenCalled();
    attemptWrite = false;
    calls.push({ form: '(fork "Fix one" "Fix two" :keep \'scale :check \'(= (scale 3) 9))' });
    await runTurn({ ...options, transport });
    expect(JSON.parse(result()!).race).toMatchObject({ winner: "fork 1",
      versions: [{ passed: true, calls: null }, { passed: true, calls: null }] });
    expect(await evaluate("(scale 3)")).toBe("9");
    await evaluate("(revert 'scale)");
    expect(await evaluate("(scale 3)")).toBe("6");
  });

  it("bisects and races the last good definition alongside an evaluated child, rerouting a broken call", async () => {
    const { evaluate, childCalls, options } = await fixture();
    const writes = vi.spyOn(options.workspace, "write");
    await evaluate('(defun scale (x) (* x 3)) (defun forbidden () (write-file "/workspace/bad" "no"))');
    await evaluate("(defun scale (x) (* x 2))");
    childCalls.push({ form: "(defun fork-1/scale (x) (if (= x 2) (forbidden) (* x 3)))" });
    const run = "(fork \"Fix\" :from 1 :keep 'scale :check '(= (scale 3) 9) :during '(loop for i from 1 to 28 collect (scale i)))";
    const { forks, bisect, race } = JSON.parse(await evaluate(run));
    expect(forks[0].task).toContain("Passed at generation 1");
    expect(bisect).toMatchObject({ good: 1, bad: 2 });
    expect(race).toMatchObject({
      standing: { passed: false, calls: null }, winner: "generation 1",
      versions: [{ passed: true, calls: 0, broken: expect.stringContaining("host operations") },
        { passed: true, calls: 20, "median-us": expect.any(Number) }],
    });
    expect(race.workload.slice(0, 3)).toEqual([3, 4, 9]);
    expect(writes).not.toHaveBeenCalled();
    expect(await evaluate("(scale 9)")).toBe("27");
    await evaluate("(revert 'scale)");
    expect(await evaluate("(scale 9)")).toBe("18");
    expect(JSON.parse(await evaluate("(fork :from '(1 2) :keep 'scale :check '(= (scale 3) 9))")))
      .toMatchObject({ race: { winner: "generation 1" } });
  });

  it("times outer calls only; recursive calls use the selected version and no call is invented", async () => {
    const { evaluate, childCalls } = await fixture();
    await evaluate("(defun scale (x) (* x 2))");
    childCalls.push({ form: "(defun fork-1/scale (x) (if (= x 0) 0 (+ 2 (fork-1/scale (1- x)))))" });
    const { race } = JSON.parse(await evaluate("(fork \"Compare\" :keep 'scale :check '(= (scale 2) 4) :during '(mapcar #'scale '(1 2 3 4 5)))"));
    expect(race).toMatchObject({ winner: null, workload: [2, 4, 6, 8, 10], standing: { passed: true, calls: 2 },
      versions: [{ passed: true, calls: 3 }] });
    expect(await evaluate("(scale 10)")).toBe("20");
  });

  it("uses the upstream strict five-percent margin, eight-call minimum, and ignores broken versions", () => {
    const row = (us: number, calls = 8) => ({ label: "fork " + us, calls, "median-us": us, broken: null });
    const standing = { ...row(100), passed: true };
    expect(choose(standing, [row(95), row(20, 7)])).toBeUndefined();
    expect(choose(standing, [{ ...row(1), broken: "failed" }, row(94), row(87)])?.label).toBe("fork 87");
    expect(choose({ ...standing, passed: null }, [row(1)])).toBeUndefined();
    expect(choose({ ...standing, passed: false }, [row(94, 7), row(155)])?.label).toBe("fork 155");
  });

  it("keeps failed siblings addressable and reports only the first eval line and tools that actually ran", async () => {
    const { calls, options, result } = await fixture();
    const transport: InferenceTransport = {
      ...options.transport,
      async *stream(request, signal): AsyncGenerator<InferenceEvent> {
        if (request.sessionId === options.sessionId) {
          yield* options.transport.stream(request, signal);
          return;
        }
        const last = request.messages.at(-1)!;
        if (last.role === "user" && last.content === "Broken") throw new Error("worker failed");
        if (last.role === "user") {
          yield { type: "tool-call", call: { id: "compute", name: "eval", arguments: {
            form: "  ;; check arithmetic\n(+ 20 22)", strings: { private: "not in the parent note" },
          } } };
          yield { type: "tool-call", call: { id: "look", name: "list_files", arguments: {} } };
          yield { type: "tool-call", call: { id: "declined", name: "write_file", arguments: { path: "/workspace/no", content: "no" } } };
          yield { type: "completed", finishReason: "tool-calls" };
        } else {
          yield { type: "text-delta", text: "Checked." };
          yield { type: "completed", finishReason: "stop" };
        }
      },
    };
    calls.push({ form: '(let ((rows (fork "Broken" "Check"))) (loop for row in rows collect (list (getf row :status) (getf row :ran))))' });
    await runTurn({ ...options, transport, approvalPolicy: {
      ...allowAllForTests, async review(tool) { return tool.name === "write_file" ? "deny" : "allow"; },
    } });
    expect(JSON.parse(result()!)).toEqual([[":failed", []], [":completed", [";; check arithmetic", "list_files"]]]);
    expect(await options.workspace.read("/workspace/no")).toBeUndefined();
    const sessions = await options.journal.listSessions();
    expect(sessions).toHaveLength(3);
    let failed = 0;
    for (const session of sessions) {
      const events = await options.journal.readEvents(session.id);
      const audit = await auditSessionHistory({ session, events });
      if (events.at(-1)?.type === "turn.failed") {
        // The transport died mid-request. It must not be rewritten into a
        // completed inference simply because the parent handled the error.
        failed++;
        expect(audit.findings).toMatchObject([{ severity: "info", code: "OPERATION_OUTCOME_UNKNOWN" }]);
      } else expect(audit.findings).toEqual([]);
    }
    expect(failed).toBe(1);
  });

  it("anchors at an earlier turn, excluding later requests and later definitions", async () => {
    const { calls, childCalls, options, result, requests } = await fixture();
    calls.push({ form: "(defun version () 1)" });
    await runTurn(options);
    calls.push({ form: '(defun version () 2) (fork "Test version" :from -1 :seconds 30)' });
    childCalls.push({ form: "(version)" });
    await runTurn({ ...options, content: "Newer instruction." });
    const [child] = JSON.parse(result()!.split("\n").at(-1)!);
    expect(child).toMatchObject({ status: "completed", answer: "child replied: 1" });
    const messages = requests.find((request) => request.sessionId === child.session)!.messages;
    expect(messages.map((m) => m.content)).not.toContain("Newer instruction.");
    expect(messages[0]!.content).toBe(options.content);
    calls.push({ form: "(version)" });
    await runTurn(options);
    expect(result()).toBe("2");
  });

  it("forks inherit an open eval's definitions but cannot replace them or fork again", async () => {
    const { calls, childCalls, options, result, requests } = await fixture();
    calls.push({ form: '(defun known () 42) (fork "Probe")' });
    childCalls.push({ form: "(known) (defun known () 0)" }, { form: '(fork "Recursive")' });
    await runTurn(options);
    const [child] = JSON.parse(result()!.split("\n").at(-1)!);
    expect(child.answer).toContain("A fork cannot fork");
    const messages = [...requests].reverse().find((request) => request.sessionId === child.session)!.messages;
    expect(messages.some((message) => message.content.includes("42\nERROR in form 2 of 2: A fork cannot replace"))).toBe(true);
    expect(await options.journal.listSessions()).toHaveLength(2);
  });

  it("fences sibling names before a whole form, allows the owner's refinement and releases claims after join", async () => {
    const { evaluate, options, calls, childCalls, result } = await fixture();
    await evaluate("(defun inherited () 42)");
    const tasks = new Map<string, string>();
    const first = new Map<string, string>();
    let release!: () => void;
    const bothAttempted = new Promise<void>((resolve) => { release = resolve; });
    const transport: InferenceTransport = {
      ...options.transport,
      async *stream(request, signal): AsyncGenerator<InferenceEvent> {
        if (request.sessionId === options.sessionId) {
          yield* options.transport.stream(request, signal);
          return;
        }
        const last = request.messages.at(-1)!;
        let form: string;
        if (last.role === "user") {
          const task = last.content;
          tasks.set(request.sessionId, task);
          form = '(progn (write-file "/workspace/' + task + '" "' + task + '") (defun local-' + task + ' () 0) ' +
            (task === "one" ? "(defun shared () 1)" : "(define-skill shared () 2)") + " (shared))";
        } else if (!first.has(request.sessionId)) {
          first.set(request.sessionId, last.content);
          if (first.size === 2) release();
          await bothAttempted;
          const other = tasks.get(request.sessionId) === "one" ? "two" : "one";
          form = last.content.includes("another fork's")
            ? '(progn (write-file "/workspace/forbidden" "bad") (defun inherited () 0))'
            : "(progn (defun shared () 77) (defun local-" + other + " () 8) (list (shared) (inherited)))";
        } else {
          yield { type: "text-delta", text: last.content };
          yield { type: "completed", finishReason: "stop" };
          return;
        }
        yield { type: "tool-call", call: { name: "eval", id: "act-" + (last.role === "user" ? 1 : 2), arguments: { form } } };
        yield { type: "completed", finishReason: "tool-calls" };
      },
    };
    calls.push({ form: '(fork "one" "two" :seconds 5)' });
    await runTurn({ ...options, transport });
    const rows = JSON.parse(result()!) as { session: string; task: string; answer: string }[];
    const lost = rows.filter((row) => first.get(row.session)?.includes("shared is another fork's"));
    expect(lost).toHaveLength(1);
    const winner = rows.find((row) => row !== lost[0])!;
    expect(winner.answer).toBe("[77,42]");
    expect(lost[0]!.answer).toContain("cannot replace an inherited definition");
    expect((await options.workspace.read("/workspace/" + winner.task))?.content).toBe(winner.task);
    expect(await options.workspace.read("/workspace/" + lost[0]!.task)).toBeUndefined();
    expect(await options.workspace.read("/workspace/forbidden")).toBeUndefined();
    for (const row of rows) {
      const events = await options.journal.readEvents(row.session);
      const completed = events.filter((event) => event.type === "tool.resulted");
      expect(completed).toHaveLength(2);
      for (const event of completed) expect(event.payload).toMatchObject({ metadata: { nodecodeDefinitions: [] } });
    }
    expect(await evaluate("(inherited) (shared)")).toContain("42\nERROR in form 2 of 2: Unknown Lisp verb: shared");
    childCalls.push({ form: "(defun shared () 9) (shared)" });
    expect(JSON.parse(await evaluate('(fork "new call")'))[0].answer).toContain("(fork: live here, not kept)\n9");
    expect(await evaluate("(progn (defun shared () 10) (defun parent-only () (shared)))")).toBe("parent-only");
    expect(await evaluate("(parent-only)")).toBe("10");
  });

  it("joins a timed-out worker and closes its own journal turn", async () => {
    const { calls, options, result } = await fixture();
    const transport: InferenceTransport = {
      ...options.transport,
      async *stream(request, signal) {
        if (request.sessionId === options.sessionId) yield* options.transport.stream(request, signal);
        else {
          signal.throwIfAborted();
          await new Promise((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        }
      },
    };
    calls.push({ form: '(fork "slow" :seconds 1)' });
    await runTurn({ ...options, transport });
    expect(result()).toContain('"status":"timeout"');
    const child = (await options.journal.listSessions()).find((session) => session.id !== options.sessionId)!;
    expect((await options.journal.readEvents(child.id)).at(-1)!.type).toBe("turn.cancelled");
  });

  it("does not claim a refused route or a changed tool registry", async () => {
    const { options } = await fixture();
    await expect(runTurn({ ...options, transport: { ...options.transport, id: "other" } })).rejects.toThrow();
    expect(sessionRuntimeKind(await options.journal.readEvents(options.sessionId))).toBe("unpinned");
  });

  it("supports lexical flet, mutually recursive labels and sequence functions without leaking helper names", async () => {
    const { evaluate } = await fixture();
    expect(await evaluate("(let ((x 19)) (flet ((plus (y) (+ x y))) (let ((x 100)) (funcall #'plus 23))))")).toBe("42");
    expect(await evaluate("(plus 7)")).toContain("Unknown Lisp verb");
    expect(await evaluate("(flet ((again (n) (again n))) (again 1))")).toContain("Unknown Lisp verb");
    const parity = "(labels ((even (n) (if (= n 0) t (odd (1- n)))) (odd (n) (if (= n 0) nil (even (1- n))))) (mapcar #'even '(0 1 2 3)))";
    expect(await evaluate(parity)).toBe("[true,null,true,null]");
    await evaluate("(defun scaled (k xs) (reduce #'+ (mapcar (lambda (v) (* k v)) xs) :initial-value 1))");
    expect(await evaluate("(scaled 3 '(4 5 6))")).toBe("46");
    expect(await evaluate("(mapcar #'+ '(3 4 5) '(1 2))")).toBe("[4,6]");
    expect(await evaluate("(reduce #'+ nil)")).toBe("0");
    expect(await evaluate("(apply #'+ 1 2 '(3 4))")).toBe("10");
    expect(await evaluate("(funcall #'(lambda (x) (1+ x)) 41)")).toBe("42");
    expect(await evaluate("(labels ((again () (again))) (again))")).toContain("budget exceeded");
  });

  it("does not reinterpret mapped data as a form or grant indirect effects", async () => {
    const { evaluate, options, calls, result } = await fixture();
    expect(await evaluate("(mapcar (lambda (x) x) '((write-file 1 2)))")).toBe('[["write-file",1,2]]');
    calls.push({ form: '(apply #\'write-file \'("/workspace/no" "denied"))' });
    const reviewed: string[] = [];
    await runTurn({ ...options, approvalPolicy: {
      ...allowAllForTests,
      async review(tool) { reviewed.push(tool.name); return tool.effect === "write" ? "deny" : "allow"; },
    } });
    expect(reviewed).toEqual(["eval", "write_file"]);
    expect(result()).toContain("Permission denied for write_file");
    expect(await options.workspace.read("/workspace/no")).toBeUndefined();
  });

  it("bounds recursion, leaves earlier definitions intact after errors, and does not evaluate a restored expression", async () => {
    const layer = new BrowserLayer();
    const verb = vi.fn();
    const run = (form: string) => layer.run(form, {}, verb, new AbortController().signal);
    expect((await run(upstream.fixtures[1] + " (/ 2 0)")).content).toContain("ERROR in form 2 of 2");
    expect((await run("(let ((x 41)) (+ x (kn-probe)))")).content).toBe("42");
    expect((await run("(defun cycle () (cycle)) (cycle)")).content).toContain("budget exceeded");
    expect(() => layer.restore('(write-file "x" "bad")')).toThrow();
    expect(verb).not.toHaveBeenCalled();
  });
});
