# Nodecode browser edition

New conversations, including the demo, run Nodecode in the page. No Docker,
SBCL, host service, SSH, or server-side agent runs behind it. Inference still
uses the chosen connection. The demo is a deterministic local transport:
type the following as separate messages and approve the operations you intend.

```lisp
/eval (new-cell "math" :description "Arithmetic")
/eval (write-file "/workspace/nodecode/cells/math/math.lisp" "(defun triple (x) (* 3 x))") (triple 14)
/eval (cells)
/eval (triple 15)
/eval (park-cell "math")
/eval (unpark-cell "math") (enter-cell "math")
/eval (leave-cell)
```

The answers include 42, a generation with the definition `triple`, then 45.
A Lisp `write-file` or `edit` on loaded source stages the complete replacement,
checks the loaded revision against the actual workspace text, and changes the
live generation only after the approved write succeeds. Removed definitions
disappear. A name collision or a non-definition top-level form rejects the
replacement. Use `(load-source "/workspace/nodecode/cells/math/math.lisp")`
after an IDE edit. Another conversation in the same Profile can use
`(enter-cell "math")` to load the file. Loaded generations, parking and current
cell are conversation-local. Files follow the Profile's actual storage tier;
a page-memory workspace is not durable across reloads.

Within a made cell, a directly evaluated function is a trial: it can run in
that turn but isn't kept. Outside a cell, top-level `defun` and code
`define-skill` forms are restored as syntax from the journal. Restoring a
conversation never replays writes or executes a source file. `(help)` lists
the dialect. The evaluator bounds input (32,768 characters), depth (64),
steps (10,000), values, definitions, cells and host calls. Every host action
receives its own approval decision; allowing eval is not a blanket grant.
Only a granted folder mount names a device filesystem.

## Multi-file cells and local functions

Write a sibling source beside the main file. The browser stages all its
definitions before accepting the write. This example starts in a fresh chat:

```lisp
/eval (new-cell "bell")
/eval (write-file "/workspace/nodecode/cells/bell/ring.lisp" "(defun ring (x) (* 3 x))")
/eval (write-file "/workspace/nodecode/cells/bell/bell.lisp" "(defun bell (xs) (reduce #'+ (mapcar #'ring xs)))") (bell '(4 7 9))
/eval (edit "/workspace/nodecode/cells/bell/ring.lisp" "3 x" "2 x") (bell '(4 7 9))
/eval (restore-plan 3)
/eval (restore-generation 3)
/eval (bell '(5 9 12))
```

The first calculation returns 60, the edit changes it to 40, and the
restored implementation computes 78 on new inputs. `(cells)` lists the
files. `enter-cell`, `load-source` and `unpark-cell` discover direct sibling
`.lisp` files named in lowercase letters, digits and single hyphens.
The main file is required. Each directory listing and file read goes
through the tool policy. A missing requested file, invalid definition,
duplicate name or refused read leaves the previous loaded cell intact.
The 32-call evaluation limit permits a listing and at most 31 source files
when loading a cell alone. The same 64 definitions per cell and 128 KiB
character budget across cells apply to all files together.

`flet` introduces lexical helpers; `labels` also permits mutual recursion.
`funcall`, `apply`, `mapcar` (to the shortest input) and left-fold `reduce`
with optional `:initial-value` accept literal `#'name`, quoted names or
inline lambda forms. These are not serializable function objects. A
function call through any of these forms uses the ordinary evaluator's
fuel, depth and host approval checks.

Ordinary lambda lists accept required arguments, `&optional`, `&rest`,
`&key`, `&allow-other-keys` and `&aux`. Optional and keyword arguments
accept defaults and supplied-p flags, including explicit keyword aliases.
Defaults run only when omitted and can use earlier bindings. For example:

```lisp
/eval (defun quote-total (qty &key (rate 10) ((:discount amount) 0 discounted) &aux (gross (* qty rate))) (list (- gross amount) discounted))
/eval (quote-total 4 :discount 5)
```

The result is `[35,true]`. The same binding rules apply to local functions,
commands and hooks; this is not a macro lambda-list reader.

## Cell commands, help and function hooks

This example starts with a source file that has not been loaded. Approve the
write and subsequent read operations you intend. In the demo, send one line
per turn:

```lisp
/eval (write-file "/workspace/nodecode/cells/bell/bell.lisp" "(defun ring (x) (* 2 x)) (define-cell bell (:section (\"bell\")) (:command \"chime\" #'ring :description \"Ring once\") (:hook 'ring (lambda (next x) (1+ (funcall next x)))) (:help :bell \"Bell\" \"A chime.\"))")
/eval (command "bell/chime" 20)
/eval (help :bell)
/eval (commands)
/eval (park-cell "bell") (commands)
/eval (unpark-cell "bell") (command "chime" 10)
```

The qualified call loads **only** the named cell through the same reviewed
listing and source reads as `load-source`. It returns 41. No startup scan or
change to the current cell is needed. The manual answers “A chime.” Parking
unregisters commands, advice and help together. A qualified call cannot
silently unpark a cell. Restarting it once re-registers the set once; the
last call returns 21. The unqualified spelling only runs a loaded command.

Each folder can contain one `define-cell` matching its name. It requires a
`:section` string path, with no native settings. A `:command` runs a named
function in the cell, `#'identity`, or an inline lambda with
ordinary Lisp arguments. A `:hook` targets one of that cell's own functions;
its first parameter is the lexical continuation, followed by the original
arguments. For instance, `(lambda (next &rest args) (1+ (apply next args)))`
forwards the caller's positional and keyword arguments. A hook cannot
intercept built-in tools or approval policy. Command
effects go through normal tool review on every invocation. An invalid
declaration rejects the whole staged update before an approved write.
Replay rebuilds registrations from recorded syntax, without invoking them.
These are Lisp commands, not new top-level composer slash commands.

## Finding and repairing a regression

Try this in a **fresh demo conversation**, one message per line. Approve
the edits as well as the evaluations.

```lisp
/eval (new-cell "math")
/eval (write-file "/workspace/nodecode/cells/math/math.lisp" "(defun triple (x) (* 3 x))")
/eval (edit "/workspace/nodecode/cells/math/math.lisp" "3 x" "4 x")
/eval (generations :newest 3)
/eval (fork :from 2 :check '(= (triple 14) 42))
/eval (generation-source 2 "math")
/eval (write-file "/workspace/nodecode/cells/math/math.lisp" (generation-source 2 "math")) (triple 14)
```

The check passes at 2 and fails at 3. Both ends are checked again before
the report identifies `cell math`. The last line separately reviews the
repair, checks the workspace revision, returns 42 and records a new
generation. It does not rewind the conversation or overwrite an editor change.

Browser generations count journaled evaluations that change kept code or
a cell's enabled state, not individual cells' revisions. A read, trial,
no-op write or denied edit does not advance the number. An evaluation's
earlier successful changes still count if a later form fails. Until the
evaluation returns, its edits are not sealed. `(generation-source N 'name)`
also retrieves a top-level kept definition. Use a third argument of
`:cell` or `:definition` if a name denotes both.

An absolute component path also works, e.g.
`(generation-source 3 "/workspace/nodecode/cells/bell/ring.lisp")`.
`(restore-plan N)` previews changes, pending writes, newer files retained
on disk and refusals. Run `(restore-generation N)` alone in an evaluation.
It restores kept definitions, selected cell and loaded cell sources as
an append-only checkpoint. Newer definitions leave the active layer, but
old history remains addressable. A child cannot reset its inherited layer.

One changed source uses the normal reviewed read and revision-checked
write. A denied or stale write leaves the loaded generation intact.
The workspace has no multi-file transaction, so the default operation
refuses multiple differing files or files with no loaded comparison
before writing anything. Use `(restore-generation N :loaded-only t)`
to switch the conversation's loaded code without changing any files.
That does not rewind the shared directory: loading from disk again
reads the current files. No restore deletes files or rewinds messages.

`:from G` spans G through the newest generation; `:from '(old new)` limits
the range. The check is a quoted Lisp form, evaluated in a fresh, bounded
copy of each selected generation's definitions, with no host tools, file
access, nested workers, live variables or model calls. A true answer scores
1, false scores 0, a Lisp error scores −1 and a blocked operation has no
score. The search assumes a passing-to-failing transition. It probes up to
four generations per round, skips unanswered points and distinguishes
`found`, `unsteady`, `clean`, `program` (oldest already failed) and
`unanswered`. A gap marks a range, not proof of which unseen edit failed.
Use `(help :generations)` for the short version.

## Forks, memory and limits

`(fork "Scout: inspect…" "Challenger: check…" :seconds 120)` runs independent
child conversations concurrently and returns joined results in task order.
A worker inherits the Profile, model, tools, shared workspace, bounded
conversation history, and a snapshot of kept definitions. The parent call
is marked interrupted in the child only. Use `:from -1` or an earlier
completed turn ID to anchor before newer instructions. The journal records
the parent head and anchor, child context seed and outcomes. Four tasks per
parent turn; maximum 900 seconds per worker. Children cannot fork or replace
inherited functions. Each joined group fences names before evaluating a
top-level definition or compound `progn`. A sibling cannot take the name,
even after the owner finishes; the owner can refine it. The group releases
its claims after the join. Worker definitions are local, not copied back.
Cancellation propagates through the existing journal loop. Tabs need to
remain active; browser suspension is not a background job guarantee.

Tasks supplied together with a generation check receive its summary for
investigation in a separately reviewed fork. The result has `bisect` and
`forks` fields. If a worker fails, Lisp still receives its status beside
its siblings' answers. `(getf row :status)` returns a keyword such as
`:completed` or `:failed`. `(getf row :ran)` lists up to 32 calls with
recorded outcomes: a tool name or the first 120 characters of an eval's
first nonblank line, excluding denied calls. Additional calls are counted
in `ranOmitted`. Joined answers are data inside Lisp, for example:

```lisp
(loop for row in (fork "Inspect the data" "Check the tests")
      collect (getf row :answer))
```

### Checked, reversible replacements

```lisp
(defun scale (x) (* 2 x))
(fork "Make scale triple its input" :keep 'scale :check '(= (scale 14) 42))
(held-definitions)
(scale 7)
(revert 'scale)
```

The worker must actually evaluate its assigned pure `(defun fork-1/scale
(x) (* 3 x))`; a reply containing code is not eligible. The fork and each
worker eval still require the usual authorization. These workers cannot
run host tools. A failed or denied candidate is excluded. The interpreter
checks whether the new lambda list accepts every existing call (including
where keyword arguments begin), renames recursive references structurally, then tests the
standing definition and each rival in separate, effect-free snapshots.
The winner is live as a **held** override in this conversation, including
on journal replay. It cannot call host verbs, even indirectly. It does
not change saved generations, a cell file or the original definition.
Revert before redefining it or restoring a generation.

A race requires a kept layer function outside a cell, a Lisp check, and
worker tasks or a generation range. With `:from G` or `:from '(old new)`,
a confirmed regression also enters the last good generation's definition,
after the workers. Negative turn anchors still select earlier worker context.
Try this in a fresh demo conversation, with no worker model needed:

```lisp
/eval (defun scale (x) (* 2 x))
/eval (defun scale (x) (* 3 x))
/eval (fork :from 1 :keep 'scale :check '(= (scale 3) 6) :during '(mapcar #'scale '(4 5)))
/eval (scale 11)
/eval (revert 'scale) (scale 11)
```

The generation wins, the workload returns `[8,10]`, then the held and
reverted versions return 22 and 33. With workers, supply tasks before the
keywords as usual. Without timings, upstream's `fork-choose` keeps a passing
original; if it failed, the first passing, unbroken alternative wins.

The browser has no shared native image traffic. Instead, the optional
`:during` form supplies a bounded, effect-free workload evaluated once in
isolation after the checks. Only actual outer calls to the target rotate
among passing versions, including the original if it passed. Recursive
calls stay with that version. A throwing challenger drops out and its call
falls back to the original. The report includes workload results, call
counts, failures and median microseconds from the browser's monotonic
clock. Resolution can be coarse, including zero readings. No calls are
invented to fill a sample. Scoring stops at 20 calls per entrant or 300
seconds; the normal evaluator limits still apply. At least eight calls
per compared version and a strictly greater than 5% median improvement
are needed to displace a passing original. A failing original gives way
to the fastest sufficiently measured alternative, or the first unbroken
passer. There is no automatic promotion after an outside-eval call.

The agent uses its profile's display name (Echo, Trace, Forge, or a name you
choose). The storage ID is not a persona. A current name from the same profile
can refresh a saved chat without rewriting its original prompt or permissions.
New prompts list installed tools and effects; native tool declarations carry
their descriptions and schemas. Task planning, bounded forks, evidence checks
and approvals run in the browser, without a Fleet daemon, shared SBCL image
or Hindsight server. `recall-log` and
`recall-entry` inspect the current conversation; `define-memory`, `index`
and `help` use Profile-scoped memory tools. BM25, recency, optional local
semantic vectors and workspace retrieval keep separate authority and lineage.
Bootstrap hashes cannot qualify a wordless Profile match. WebGPU availability
is distinct from an observed active semantic worker backend (WebGPU or WASM).

In Memory, choose **Hybrid** for BM25 with local vectors or **BM25** to
rank by words and identifiers before the result limit. Conversation search
stays literal. A workspace result links to its passage in the editor and to
its file in the relationship inspector. Exact words are distinguished from
a passage without a literal match. The editor preserves unsaved drafts and
follows a moved passage only when its text is unambiguous. Use Ctrl/Cmd+F
to search the current buffer, Enter or Shift+Enter for next or previous,
and Ctrl+G for a logical line. On touch use **Find**, then **Line**.

This source port deliberately omits native packages, ASDF, filesystem links,
arbitrary reader macros, unbounded evaluation, native jobs and subprocesses,
native image or Git history bisection, shell checks and background traffic
sampling. This is not full Common Lisp. It does not implement native
`define-cell` settings, start/stop thunks, tools, routes, lanes, cross-cell
or gateway hooks, movable session heads with KV
rewind, simultaneous worker steering or shared-image symbol ownership.
A cell is a directory of browser workspace definitions, not a native
ASDF system or auto-committed Git repository. PRIME and core histories retain
their engine per the [selection contract](PRIME-RUNTIME-GATE.md).

## Updating vanilla Nodecode

[Upstream](https://github.com/nodecode-ai/nodecode) is MIT-licensed. See
[LICENSE](../src/nodecode/LICENSE), [NOTICE](../src/nodecode/NOTICE), and
[the pin](../src/nodecode/upstream.json). The 24 tracked files include
the function advice and provisional replacement contracts. The pin includes source and test
digests, exact Lisp functions for fork anchors/status, probe spacing, knowledge classification
and cell names, the four race bounds, and upstream executable test fixtures,
including 11 argument-compatibility cases. No upstream network
access occurs when running Airship.

1. Run `node scripts/nodecode-upstream.mjs --check` against public main, or
   pass a full commit ID after `--check`. Drift names the tracked files.
2. Inspect the upstream diff and `node scripts/nodecode-upstream.mjs --candidate SHA`.
   The script never executes downloaded code. Review license, adapters,
   provider-tool contracts, and changes outside the tracked file list.
3. Run `node scripts/nodecode-upstream.mjs --update SHA` for the reviewed
   revision. This refreshes the portable forms and fixtures, not the TypeScript
   host adapters. Changed bounds, missing fixtures or changed notices stop
   the update for review.
4. Check the generated diff and run `npm run typecheck`,
   `npx vitest run src/nodecode src/retrieval src/load-agent-runtime.test.ts`
   and `npx playwright test e2e/nodecode.spec.ts e2e/nodecode-cells.spec.ts`. Rerun the cell example
   on both desktop and touch before release.
