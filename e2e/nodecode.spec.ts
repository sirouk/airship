import { expect, test } from "@playwright/test";
import { selectAskFirst } from "./support/approvals";
import { waitForShellSettled } from "./support/settled";

test("fresh demo asks to execute but auto-approves the resulting workspace write", async ({ page }) => {
  await page.goto("/#chat");
  await waitForShellSettled(page);
  await expect(page.getByRole("button", { name: "Conversation approval policy" })).toContainText("Auto Approve");
  await page.getByRole("combobox", { name: "Message Airship" })
    .fill('/eval (write-file "/workspace/auto.txt" "requested")');
  await page.getByRole("button", { name: "Send message" }).click();
  const dialog = page.getByRole("dialog", { name: "Allow eval once?" });
  const preview = dialog.locator("#approval-description pre");
  await expect(preview).toBeInViewport();
  expect(JSON.parse(await preview.innerText()).form).toBe('(write-file "/workspace/auto.txt" "requested")');
  await expect(dialog.locator(".approval-assurance")).toBeVisible();
  await expect(dialog.getByText(/Try \(help\)/u)).toBeHidden();
  await expect(dialog.locator(".approval-escape-hint")).toBeInViewport();
  await dialog.getByRole("button", { name: "Allow once" }).click();
  await expect(page.locator(".transcript")).toContainText("Nodecode result: Wrote", { timeout: 20_000 });
});

test("Ask First runs browser Lisp and separately reviews its file effects", async ({ page }, info) => {
  test.slow(); // Twelve independently approved turns, including a regression and repair.
  const mobile = info.project.name === "mobile-chromium";
  await page.goto("/#chat");
  await waitForShellSettled(page);
  await selectAskFirst(page);
  const composer = page.getByRole("combobox", { name: "Message Airship" });
  const submit = async (form: string) => {
    await composer.fill("/eval " + form);
    if (mobile) await page.getByRole("button", { name: "Send message" }).tap();
    else await composer.press("Enter");
  };
  const decide = async (tool: string, allow: boolean) => {
    const dialog = page.getByRole("dialog", { name: "Allow " + tool + " once?" });
    await expect(dialog).toBeVisible();
    const button = dialog.getByRole("button", { name: allow ? "Allow once" : "Deny" });
    if (mobile) await button.tap();
    else await button.press("Enter");
  };
  const approveRevision = async () => {
    await decide("eval", true);
    await expect(page.getByRole("dialog", { name: /Allow (read_file|write_file) once/u })).toBeVisible();
    if (await page.getByRole("dialog", { name: /Allow read_file/u }).isVisible()) await decide("read_file", true);
    await decide("write_file", true);
  };
  const transcript = page.locator(".transcript");
  await submit("(defun twice (x) (* 2 x)) (twice 21)");
  await decide("eval", true);
  await expect(transcript).toContainText(/Nodecode result: twice\s+42/u);
  await submit('(write-file "/workspace/review.txt" "not granted")');
  await decide("eval", true);
  await decide("write_file", false);
  await expect(transcript).toContainText("Permission denied for write_file");
  await submit("(twice 22)");
  await decide("eval", true);
  await expect(transcript).toContainText("Nodecode result: 44");
  await submit('(new-cell "math")');
  await decide("eval", true);
  await decide("write_file", true);
  await expect(transcript).toContainText("Nodecode result: /workspace/nodecode/cells/math/");
  await submit('(write-file "/workspace/nodecode/cells/math/math.lisp" "(defun triple (x) (* 3 x))") (triple 14)');
  await approveRevision();
  await expect(transcript).toContainText(/Nodecode result: Wrote[\s\S]+42/u);
  await submit("(triple 15)");
  await decide("eval", true);
  await expect(transcript).toContainText("Nodecode result: 45");
  await submit("(cells)");
  await decide("eval", true);
  await expect(transcript).toContainText(/"generation":2,"enabled":true,"definitions":\["triple"\]/u);
  // A trial, a read or a denied effect must never become a sealed generation.
  await submit('(defun triple (x) 0) (triple 14)');
  await decide("eval", true);
  await expect(transcript).toContainText("live trial, not kept");
  await submit('(edit "/workspace/nodecode/cells/math/math.lisp" "3 x" "4 x") (triple 14)');
  await approveRevision();
  await expect(transcript).toContainText(/Wrote[^\n]+\s+56/u);
  await submit("(fork :from 3 :check '(= (triple 14) 42))");
  await decide("eval", true);
  await expect(transcript).toContainText("Passed at generation 3 and failed by 4, both checked twice. Changes: cell math.");
  await submit('(generation-source 3 "math")');
  await decide("eval", true);
  await expect(transcript).toContainText("Nodecode result: (defun triple (x) (* 3 x))");
  await submit('(write-file "/workspace/nodecode/cells/math/math.lisp" (generation-source 3 "math")) (triple 16)');
  await approveRevision();
  await expect(transcript).toContainText(/Wrote[^\n]+\s+48/u);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
