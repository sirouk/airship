import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

// Read by name, not via the barrel: shell.css carries a media query with the
// identical condition list (`platform-shell.css:147` agreement rules), so a
// barrel read would find that block first and swallow the cascade between the
// two — matching selectors dozens of sheets away from the rules under test.
const styles = await readFile(new URL("./routes.css", import.meta.url), "utf8");

/*
 * The defect this contract pins: at the phone + landscape breakpoints the
 * chips row was restyled from `flex: 0 0 auto` (chips keep their natural
 * width) to `width: 100%; overflow-x: auto`. Inside a scroll container whose
 * children carry `min-width: 0` under the default `flex-shrink: 1`, the
 * browser compresses every chip instead of scrolling — so at 430px the row
 * rendered "2 ev…", "N 4 claims" and "3…", mid-text, with nothing to scroll
 * to and rename and `+` off the right edge. The fix is the relief valve the
 * sessions toolbar documented at 1180px: wrap, pay in height, clip nothing,
 * hide nothing.
 */
const phoneBlock =
  styles.match(
    /@media \(max-width: 640px\), \(max-width: 950px\) and \(max-height: 500px\) \{([\s\S]*?)\n@media \(min-width: 641px\)/u,
  )?.[1] ?? "";

/* The landscape phone gets its own block, and it overrides the portrait one
   selector by selector — so what it does *not* restate is as load-bearing as
   what it does. */
const landscapeBlock =
  styles.match(
    /@media \(min-width: 641px\) and \(max-width: 950px\) and \(max-height: 500px\) \{([\s\S]*?)\n@media \(prefers-reduced-transparency/u,
  )?.[1] ?? "";

/* The resting recipes the two verbs and the switcher carry at every width live
   in `chat.css`, and so does the pointer-axis floor that raises them; the phone
   block above is the width-axis copy. Read by name for the same reason the
   sheet above is: the barrel would fold four sheets of matching selectors in. */
const chatStyles = await readFile(new URL("./chat.css", import.meta.url), "utf8");

describe("session bar at phone width", () => {
  /*
   * The one-row header.
   *
   * The previous contract pinned a full second row for the chips cluster (a
   * measured 103px of session bar at 390×844, two decks of chrome above every
   * conversation). The design is now one 48px row: the title takes what is
   * left after the indicators price themselves, the indicators never shrink
   * below their own words, and when arithmetic cannot hide the surplus the
   * cluster scrolls inside itself rather than buying a second deck. What the
   * chips may never do is compress mid-text, which is the defect both
   * versions of this contract exist against.
   */
  it("keeps the indicators on the title's single row", () => {
    const chips = phoneBlock.match(/\.session-bar__chips \{([^}]+)\}/u)?.[1] ?? "";

    expect(chips).toContain("grid-column: 2");
    expect(chips).toContain("grid-row: 1");
    expect(chips).toContain("flex-wrap: nowrap");
    // In-row overflow is what keeps a 320px bar from spending a second deck:
    // the strip scrolls rather than compressing a chip. It moved onto the
    // instruments, so the two verbs beside them cannot be carried off by it.
    const instruments = phoneBlock.match(/\.session-bar__instruments \{([^}]+)\}/u)?.[1] ?? "";
    expect(instruments).toContain("overflow-x: auto");
  });

  it("never shrinks a chip below its own words", () => {
    const children = phoneBlock.match(/\.session-bar__instruments > \* \{([^}]+)\}/u)?.[1] ?? "";
    expect(children).toContain("flex: 0 0 auto");
  });

  /*
   * Two guarantees the one-row design was missing, both measured on this build
   * before they were added.
   *
   * "The title takes what is left" had no floor, and the arithmetic took all of
   * it: the conversation name rendered 38px wide at 390px and the identity
   * block 2px at 320px, so the H1 read "Ge…" beside six fully legible chips.
   * The element that answers "which conversation is this" was the only thing
   * on the bar that had been priced at zero.
   *
   * And when the surplus scrolled, it carried the verbs with it: `+` left the
   * strip at 390px and Rename followed at 320px. A reading you scroll to is
   * still a reading; a verb you scroll to is a verb nobody finds. So the
   * readings scroll and the actions are pinned.
   */
  it("gives the conversation's own name a floor", () => {
    const bar = phoneBlock.match(/\.session-bar \{([^}]+)\}/u)?.[1] ?? "";
    /*
     * The floor was a flat `7rem`, and a flat length is a floor that never
     * becomes a ceiling: measured on this build the title rendered 85px at 430,
     * 390, 360 and 320 alike — eight characters at every portrait width,
     * because an absolute minimum takes no share of a wider bar. The `min()`
     * form spends the two slots this package retired (the skills chip and the
     * pencil button) on the element they were crowding, and still yields at
     * 320px where 40vw is the smaller term.
     */
    expect(bar).toMatch(/grid-template-columns:\s*minmax\(\s*min\(9rem,\s*40vw\)/u);
  });

  it("pins the verb outside the strip that scrolls", () => {
    // Rename is not in this list any more, and not because it stopped
    // mattering: the title starts the rename on a tap now, so the verb travels
    // with the thing it renames instead of with `+`. What may never regress is
    // `+` being carried off by the instrument scroll.
    const pinned = [...phoneBlock.matchAll(/\.session-bar__new \{([^}]+)\}/gu)].map((rule) => rule[1] ?? "");
    expect(pinned.join(""), "new conversation must not be carried off by the instrument scroll").toContain("flex: 0 0 auto");
    const shrinkable = phoneBlock.match(/\.session-bar__chips > \.session-bar__instruments \{([^}]+)\}/u)?.[1] ?? "";
    expect(shrinkable, "the readings are the row's one shrinkable child").toContain("flex: 0 1 auto");
  });

  it("keeps 44px hit targets for every phone chip and action", () => {
    const targets = phoneBlock.match(
      /\.session-status-chip,\s*\.journal-chip,\s*\.session-model-chip,\s*\.session-bar__new,\s*\.session-bar \.session-runtime \{([^}]+)\}/u,
    )?.[1] ?? "";
    // The token, not a copy of the number: `--touch-target` is the one place
    // the 44px floor is declared, and it was written out longhand 144 times.
    expect(targets).toContain("min-height: var(--touch-target)");
  });

  it("clips shed labels into the accessible tree rather than removing them", () => {
    // A shed label is a layout instruction — `display: none` would take it out
    // of the accessibility tree, which is the one theft `clip-path` refuses to
    // do. The skills label used to be measured here too; there is no skills
    // chip on this bar to shed, because the set it counted is stated in full in
    // the runtime chip's sheet rather than clipped into an accessible name.
    expect(phoneBlock).not.toContain(".session-skills-chip");
    for (const selector of [
      // The demo chip sheds its qualifier, not its word: measured at 390×844
      // the whole-label shed left the phone with no visible statement anywhere
      // that a deterministic demo was answering.
      ".session-model-chip--demo .session-model-chip__qualifier",
    ]) {
      const escaped = selector.replaceAll(".", "\\.").replaceAll(" ", "\\s");
      const rule = phoneBlock.match(new RegExp(`${escaped} \\{([^}]+)\\}`, "u"))?.[1] ?? "";
      expect(rule).toContain("clip-path: inset(50%)");
      expect(rule).not.toContain("display: none");
    }
  });

  /*
   * The shed ladder that keeps one row possible.
   *
   * Below 480px the status chip's word and count step behind the seal, and
   * below 400px both secondary counts follow: a bare number beside a bare
   * number is what the units were added to prevent, so each goes whole. Every
   * shed is a clip into the accessibility tree — the complete claim stays in
   * the trigger's accessible name and the popover a tap opens — and the row
   * may not buy its width back by shrinking a chip or a target.
   */
  const narrowBlock = phoneBlock.match(/@media \(max-width: 480px\), \(max-height: 500px\) \{([\s\S]*?)\n  \}/u)?.[1] ?? "";
  const narrowestBlock = phoneBlock.match(/@media \(max-width: 400px\), \(max-height: 500px\) \{([\s\S]*?)\n  \}/u)?.[1] ?? "";

  it("sheds the count below 480px but leaves the storage label visible", () => {
    expect(narrowBlock).not.toContain(".session-status-chip__word,");
    const rule = narrowBlock.match(
      /\.session-status-chip__count \{([^}]+)\}/u,
    )?.[1] ?? "";
    expect(rule).toContain("clip-path: inset(50%)");
    expect(rule).not.toContain("display: none");
  });

  it("below 400px sheds nothing a target could be measured against", () => {
    // A count sheds as a count. Shedding the unit alone would leave the two
    // adjacent chips reading as two numbers of unstated kind.
    expect(narrowestBlock).not.toContain("__unit");
    // The row may not buy its width back by shrinking a chip or a target.
    expect(narrowestBlock).not.toContain("min-height");
    expect(narrowestBlock).not.toContain("flex-shrink");
    // Every chip stays mounted at every width: clipping carries the shed,
    // `display: none` on a chip would take it out of the accessibility tree.
    expect(narrowestBlock).not.toMatch(/\.session-[a-z-]+ \{ display: none/u);
  });
});

describe("session bar in landscape", () => {
  /*
   * The block says the cluster "stays one line beside the folded title", and
   * for one release it did the opposite of that.
   *
   * The portrait block pins `.session-bar__chips` to `grid-column: 2` *and*
   * `grid-row: 1`. Landscape released only the column, which left the chips
   * the one child of the bar with a definite row — and auto-placement resolves
   * definite positions first, so the cluster took the `minmax(0, 1fr)` title
   * track and the H1, first in the DOM, was pushed into the trailing `auto`
   * column. Measured at 932×430: every chip hard left, the conversation's own
   * name hard right, ~500px of nothing between them, and the reading order
   * every other width ships reversed.
   */
  it("lets both children auto-place in DOM order", () => {
    const chips = landscapeBlock.match(/\.session-bar__chips \{([^}]+)\}/u)?.[1] ?? "";
    expect(chips, "the landscape block exists and owns the cluster").toContain("grid-column: auto");
    expect(chips, "the portrait row pin is released with the column, not left behind")
      .toContain("grid-row: auto");
  });
});

describe("session bar under a coarse pointer", () => {
  /*
   * A floor written against a width is a floor a tablet walks under.
   *
   * Every 44px target on this bar is declared inside
   * `(max-width: 640px), (max-width: 950px) and (max-height: 500px)`, and a
   * portrait iPad at 768×1024 matches neither clause. Measured there: the
   * journal chip's `⌗` and the `+` rendered ~25px circles and the conversation
   * switcher a bare 28px glyph — the three icon-only verbs of the bar, all
   * below the minimum, in the same frame as the topbar's `⌘K`, gear and shield
   * at their full 44. What a finger has to find is decided by the pointer.
   */
  it("floors the icon-only verbs on the pointer axis, not only on the width axis", () => {
    // The sheet keeps several coarse-pointer blocks, each beside the recipe it
    // raises, so the block is found by what it floors rather than by position.
    // Splitting these four across two blocks would leave one of them behind,
    // which is the shape of the defect itself, so one block has to hold them.
    const blocks = [...chatStyles.matchAll(/@media \(pointer: coarse\) \{([\s\S]*?)\n\}\n/gu)]
      .map((match) => match[1] ?? "");
    const verbs = [
      ".journal-chip__branch",
      ".journal-chip__record",
      ".session-bar__new",
      ".session-bar__switch.menu-select.compact .menu-select-trigger",
    ];
    const floor = blocks.find((block) => block.includes(".session-bar__new")) ?? "";
    for (const selector of verbs) {
      expect(floor, `${selector} is inside the coarse-pointer floor`).toContain(selector);
    }
    // Both axes, and the token rather than a copy of the number — the same two
    // rules the width-axis copy above is held to.
    expect(floor).toContain("min-width: var(--touch-target)");
    expect(floor).toContain("min-height: var(--touch-target)");
  });

  it("declares the floor after the resting recipes it has to outrank", () => {
    /*
     * `.journal-chip__record` and the switcher's trigger carry their 26px and
     * 28px resting heights in this same sheet at the same specificity, so the
     * floor only wins by source order. Declared in `tokens.css` beside the
     * primitive `(pointer: coarse)` block — which is where a floor belongs by
     * every other reading — it would have lost the cascade to the very numbers
     * it exists to raise, silently, with the rule present and inert.
     */
    const resting = chatStyles.indexOf(".journal-chip__record {");
    const trigger = chatStyles.indexOf(".session-bar__switch.menu-select.compact .menu-select-trigger {");
    // The block itself, not whichever coarse-pointer block happens to come
    // first in the sheet — the sheet keeps four of them.
    const floor = chatStyles.indexOf("@media (pointer: coarse) {\n  .journal-chip__branch");
    expect(floor, "the session bar's coarse-pointer floor exists").toBeGreaterThan(-1);
    expect(resting).toBeGreaterThan(-1);
    expect(trigger).toBeGreaterThan(-1);
    expect(floor).toBeGreaterThan(resting);
    expect(floor).toBeGreaterThan(trigger);
  });
});
