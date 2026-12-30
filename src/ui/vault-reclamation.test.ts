import { describe, expect, it } from "vitest";
import { describeReclamation } from "./vault-reclamation";

const queue = {
  queueReadable: true, queued: 0, aged: 0, deferredYoung: 0, skippedUnverifiable: 0,
  reconciledReferenced: 0, requested: 0, reclaimed: 0, retained: 0, reclaimedKeys: [],
  retainedKeys: [], keysTruncated: false, confirmationCommitted: "not-needed" as const,
};

describe("Vault cleanup summary", () => {
  it("distinguishes unreadable and empty queues", () => {
    const untracked = { status: "unavailable" } as const;
    expect(describeReclamation({ queue, untracked })).toContain("No objects eligible");
    expect(describeReclamation({ queue: { ...queue, queueReadable: false }, untracked })).toContain("could not read");
  });

  it("counts only confirmations and reports incomplete work", () => {
    const result = describeReclamation({
      queue: { ...queue, requested: 1, reclaimed: 1, confirmationCommitted: "uncommitted" },
      untracked: { status: "truncated", examined: 5, agedCandidates: 3, requested: 3, reclaimed: 2, retained: 1 },
    });
    expect(result).toContain("3 of 4");
    expect(result).toContain("1 unconfirmed");
    expect(result).toContain("queue update failed");
    expect(result).toContain("more objects to check");
  });
});
