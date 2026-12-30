# Agent runtime gate — selection contract (binding)

`src/load-agent-runtime.ts` resolves each turn from the session journal.
The manifest pins its tool and prompt surface; a caller cannot silently
re-engine a journal. [Nodecode](NODECODE.md) is the new-session engine.

## Runtime selection

1. A durable `nodecode.session.runtime.selected` marker pins Nodecode.
   Otherwise `prime.*` records pin PRIME, including the legacy
   `prime.session.runtime.seal` spelling. Ordinary turn/inference history
   without either marker pins airship-core. A newly created journal with
   neither is unpinned.
2. An explicit runtime must agree with any pin. Without an explicit choice,
   use the pin or, when unpinned, Nodecode. This includes the demo. Dynamic
   imports happen only for the chosen engine; chunk recovery never selects
   a different engine.
3. Nodecode commits the first marker and user request together against the
   admitted journal head. A failed preflight cannot claim the conversation.
   PRIME uses its own existing selection marker. For an engine switch fork
   to a new conversation with its own compatible manifest.
4. `getAgentRuntimeStatus` reads the same rule. The UI distinguishes an
   unpinned default from recorded history; it does not claim that a stored
   engine marker is an integrity check. The Nodecode record class is
   `nodecode-selection`.

## Existing PRIME implementation notes

The following milestones describe the compatibility engine, not the
new-session default.

## Acceptance status — W1–W6 implemented

- [x] W1 — default-on gate: **landed**. The credential bridge is in
  (`runPrimeTurn` forwards the caller's transport, retry-wrapped), the
  unpinned branch selects prime for every transport including
  `airship-demo`, and journal pins plus fork-the-session refusals behave as
  specified (`src/load-agent-runtime.ts`). The test gap that let this branch
  narrow unnoticed is closed too: `src/load-agent-runtime.test.ts` now
  covers gate *selection* — default-on, the dead demo carve-out, engine
  invariance across four vendor transports, both pin directions, both
  refusal sentences, and an override an unpinned journal does not
  contradict — alongside explicit current-marker and historical-read cases.
  `runTurn` routing is asserted at the module boundary the gate crosses.
- [x] W2 — boundary semantics in the session authority:
  `turn.context.selected` (v2-required manifests), pinned
  `planContextCompression` with bytes/token calibration and the transport
  summarizer, live-environment snapshots, plan restatement after summary
  only, protocol-v1 gates byte-identical to core
  (`src/prime/runtime/session.ts`, `session-boundary.test.ts` 15 tests
  including two-engine byte-parity).
- [x] W3 — fork-context admission: v1 replay-only gate first, seed at
  events[1], digest check, `primeMaterializeForkOptions` byte-equal
  to core's literals; refusals byte-identical (`src/prime/runtime/
  fork-admission.ts`, 7 tests); session wiring at turn open feeds both
  `materializeMessages` sites and the compression closure
  (`session-fork.test.ts` 3 integration tests).
- [x] W4 — read-effect batch parallelism: `planPrimeToolBatches` /
  `executePrimeBatch` mirror `readEffectBatch` (allSettled, abort blocks
  starts never settlements), and the agent loop gained the mixed-step
  batched lane the session drives via `executionMode` declared from the
  registry effect vocabulary (`src/prime/agent/tool-batches.ts`,
  `agent-loop.ts`, `session-batches.test.ts` journal records).
- [x] W5 — conversation naming: the bounded deterministic first-prompt
  title from `src/core/conversation-title.ts` is applied locally. Naming makes
  no provider request, creates no inference-usage event, and cannot delay or
  consume the visible turn (`src/prime/runtime/runtime.ts` plus core tests).
- [x] W6 — runtime status authority + lazy UI tag (see above;
  `agent-runtimes.test.ts` and `agent-runtime-status.test.ts`).

## Follow-up seams (not gate blockers)

Host-scheduled heartbeat ticks, guided skill authoring, optional MCP transport,
and stock Pyodide engine selection remain explicit follow-up work in
`docs/PRIME-MILESTONES.md`. Provider authorization is not a hidden Prime
milestone: the stock static product exposes API-key setup, and the companion
extension may relay only authority an integration already obtained.

## Checks (run-book)

1. `npx tsc --noEmit` → 0 errors tree-wide.
2. `npx vitest run src/prime` → all passing; environment-qualified Pyodide
   cases skip unless their live flag and pinned pack are available.
3. `npm test` → 0 failed. (Counts are deliberately not quoted here: a
   run-book that names a tally goes stale the first time anyone adds a
   test, and the two frozen tallies this section used to carry were both
   wrong within days.)
4. `npm run build:static` → clean; `runtime-*.js` and
   `agent-runtime-status-*.js` lazy, zero eager HTML preload.
