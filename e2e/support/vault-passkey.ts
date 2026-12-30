import { expect, type Page } from "@playwright/test";

export async function preparePasskey(page: Page, baseURL: string) {
  // Chromium disallows WebAuthn on a numeric IP, including loopback.
  const url = new URL("/#vault", baseURL);
  url.hostname = "localhost";
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal",
      hasResidentKey: true, hasUserVerification: true, isUserVerified: true,
      automaticPresenceSimulation: true, hasPrf: true, hasHmacSecret: true,
    },
  });
  await page.goto(url.toString());
}

export async function linkPasskey(page: Page, recovery: string) {
  await page.getByRole("button", { name: "Set up a passkey" }).click();
  await page.getByLabel("Confirm with your saved recovery key").fill(recovery);
  await page.getByRole("button", { name: "Create passkey" }).click();
  await expect(page.getByText("Passkey verified and saved.")).toBeVisible();
  await expect(page.getByLabel("Confirm with your saved recovery key")).toHaveCount(0);
}
