import type { VaultReclamationSweepReceipt } from "../vault/reclamation";

/** Report only provider-confirmed removals; an incomplete scan isn't an empty queue. */
export function describeReclamation({ queue, untracked }: Pick<VaultReclamationSweepReceipt, "queue" | "untracked">) {
  const remote = untracked.status === "unavailable" ? undefined : untracked;
  const confirmed = queue.reclaimed + (remote?.reclaimed ?? 0);
  const offered = queue.requested + (remote?.requested ?? 0);
  const retained = queue.retained + (remote?.retained ?? 0);
  const parts = [];
  if (offered) parts.push(`${confirmed} of ${offered} objects confirmed moved to trash`);
  if (retained) parts.push(`${retained} unconfirmed, kept for retry`);
  if (queue.deferredYoung) parts.push(`${queue.deferredYoung} inside the safety window`);
  if (queue.skippedUnverifiable) parts.push(`${queue.skippedUnverifiable} kept because references could not be checked`);
  if (queue.confirmationCommitted === "uncommitted") parts.push("queue update failed; recheck next time");
  if (!queue.queueReadable) parts.push("could not read the cleanup queue");
  if (remote?.status === "truncated") parts.push("more objects to check; run again");
  if (remote?.status === "failed") parts.push("provider scan failed");
  return parts.length ? `Cleanup: ${parts.join("; ")}.` : "No objects eligible for cleanup.";
}
