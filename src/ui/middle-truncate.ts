/** The strip's default label budget: 15ch, measured against 9 open editor tabs. */
export const TAB_LABEL_MAX = 15;

/**
 * Truncate in the middle, so a file keeps its extension.
 *
 * `really-long-component-name-panel.tsx` ellipsised at the end becomes
 * `really-long-comp…`, which loses the one part of a filename that says what
 * the file *is*. The whole string stays in `detail`, which is both the
 * accessible name and a visible row in the overflow panel.
 */
export function middleTruncate(label: string, max: number = TAB_LABEL_MAX): string {
  const characters = [...label];
  if (max < 3 || characters.length <= max) return label;
  const tail = Math.max(1, Math.floor((max - 1) / 2));
  const head = max - 1 - tail;
  return `${characters.slice(0, head).join("")}…${characters.slice(characters.length - tail).join("")}`;
}
