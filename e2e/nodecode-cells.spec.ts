import { expect, test } from "@playwright/test";
import { selectAskFirst } from "./support/approvals";
import { waitForShellSettled } from "./support/settled";

test("approved eval autoloads a cell command, unregisters it and races a prior generation", async ({ page }, info) => {
  test.slow();
  const mobile = info.project.name === "mobile-chromium";
  await page.goto("/#chat");
  await waitForShellSettled(page);
  await selectAskFirst(page);
  const composer = page.getByRole("combobox", { name: "Message Airship" });
  const approval = page.getByRole("dialog", { name: /^Allow (eval|list_files|read_file|write_file) once\?$/u });
  const reviews: string[] = [];
  await page.addLocatorHandler(approval, async dialog => {
    reviews.push(await dialog.getByRole("heading").innerText());
    const yes = dialog.getByRole("button", { name: "Allow once" });
    if (mobile) await yes.tap();
    else await yes.press("Enter");
  }, { noWaitAfter: true });
  const run = async (form: string, expected: string | RegExp) => {
    await composer.fill("/eval " + form);
    if (mobile) await page.getByRole("button", { name: "Send message" }).tap();
    else await composer.press("Enter");
    await expect(page.locator(".message.assistant").last()).toContainText(expected, { timeout: 20_000 });
  };
  const source = '(defun ring (x &key (factor 2)) (* x factor)) (define-cell bell (:section ("bell")) '
    + '(:command "chime" #\'ring) (:hook \'ring (lambda (next &rest args) (1+ (apply next args)))) (:help :bell "Bell" "A chime."))';
  await run('(write-file "/workspace/nodecode/cells/bell/bell.lisp" ' + JSON.stringify(source) + ')', "Nodecode result: Wrote");
  await run('(command "bell/chime" 10 :factor 4)', "Nodecode result: 41");
  await run("(help :bell)", "Nodecode result: A chime.");
  await run('(park-cell "bell") (commands)', /Nodecode result: bell\s+\[\]/u);
  await run("(defun scale (x) (* 2 x)) (scale 3)", /Nodecode result: scale\s+6/u);
  await run("(defun scale (x) (* 3 x)) (scale 3)", /Nodecode result: scale\s+9/u);
  await run("(fork :from 3 :keep 'scale :check '(= (scale 3) 6) :during '(mapcar #'scale '(4 5)))", /"winner":"generation 3".*"workload":\[8,10\]/u);
  await run("(scale 11)", "Nodecode result: 22");
  await run("(revert 'scale) (scale 11)", /Nodecode result: scale\s+33/u);
  expect(reviews.filter(title => title === "Allow eval once?")).toHaveLength(9);
  expect(reviews).toContain("Allow write_file once?");
});
