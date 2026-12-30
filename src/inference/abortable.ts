/** Some stream bodies and verification libraries do not observe the fetch signal. */
export async function abortable<T>(signal: AbortSignal, start: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([start(), stopped]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
