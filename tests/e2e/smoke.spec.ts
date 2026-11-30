import { test, expect, type Page } from "@playwright/test";

/** End-to-end against the production build in TEST MODE (sandbox providers, sample data, no real accounts). */
async function signIn(page: Page) {
  await page.goto("/login");
  await page.fill("input[name=email]", "owner@example.test");
  await page.fill("input[name=password]", "sample-password-123");
  await page.click('button:has-text("Sign in")');
  await page.waitForURL("**/");
}

test("every section loads for a signed-in owner and shows test-mode labeling", async ({ page }) => {
  const failures: string[] = [];
  page.on("response", (r) => r.status() >= 500 && failures.push(`${r.status()} ${r.url()}`));
  await signIn(page);
  await expect(page.getByText("TEST MODE — sandbox providers only")).toBeVisible();
  for (const path of ["/", "/workspace/research", "/workspace/books", "/workspace/listings", "/workspace/orders", "/workspace/analytics", "/approvals", "/automation", "/integrations", "/assets", "/settings"]) {
    const res = await page.goto(path);
    expect(res?.status(), path).toBe(200);
    await expect(page.locator("h1")).toBeVisible();
  }
  await page.goto("/workspace/books");
  await expect(page.getByText("SAMPLE DATA").first()).toBeVisible();
  expect(failures).toEqual([]);
});

test("unauthenticated users are redirected and files are protected", async ({ page, request }) => {
  await page.goto("/settings");
  await expect(page).toHaveURL(/\/login/);
  expect((await request.get("/api/files/00000000-0000-0000-0000-000000000000")).status()).toBe(401);
  expect((await request.get("/api/cron/tick")).status()).toBe(401);
  expect((await request.post("/api/webhooks/etsy", { data: "{}" })).status()).toBeGreaterThanOrEqual(400);
});

test("template → sample proof → approval → listing → draft sync approval → test order waits for production approval", async ({ page }) => {
  test.setTimeout(240_000);
  await signIn(page);
  await page.goto("/workspace/books");
  await page.locator('button:has-text("Generate sample")').first().click();
  await expect(page.getByText("Sample book generated.")).toBeVisible({ timeout: 120_000 });
  await page.getByRole("link", { name: "Proof" }).first().click();
  await expect(page.getByRole("heading", { name: /Preflight/ })).toBeVisible();
  await expect(page.getByText("Fonts embedded", { exact: true })).toBeVisible();
  await page.goto("/workspace/books");
  await page.getByRole("button", { name: "Approve", exact: true }).first().click();
  await page.locator("dialog[open]").getByRole("button", { name: "Approve" }).click();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await page.reload();
  await page.locator('button:has-text("Create listing")').first().click();
  await expect(page.getByText(/Local draft listing created/)).toBeVisible();
  await page.goto("/workspace/listings");
  await page.locator("table a").first().click();
  await page.fill("input[name=taxonomyId]", "1");
  await page.selectOption("select[name=shippingProfileId]", { index: 1 });
  await page.selectOption("select[name=returnPolicyId]", { index: 1 });
  await page.selectOption("select[name=readinessStateId]", { index: 1 });
  await page.fill("input[name=productionPartnerIds]", "81001");
  await page.click('button:has-text("Save locally")');
  await expect(page.getByText("Listing saved locally")).toBeVisible();
  await page.reload();
  await page.click('button:has-text("Send draft to Etsy")');
  await expect(page.getByText("Preview sent to the Approvals inbox.")).toBeVisible();
  await page.goto("/approvals");
  await page.locator("table a").first().click();
  await expect(page.getByText("Etsy SANDBOX shop")).toBeVisible();
  await page.click('button:has-text("Approve…")');
  await page.click('dialog[open] button:has-text("Approve and run")');
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await page.goto("/workspace/listings");
  await page.locator("table a").first().click();
  await expect(page.getByText("etsy draft").first()).toBeVisible();
  await page.click('button:has-text("Create test order")');
  await expect(page.getByText(/TEST order created/)).toBeVisible({ timeout: 120_000 });
  await page.goto("/approvals");
  await expect(page.getByText(/Create print order for Etsy receipt/)).toBeVisible();
  await expect(page.getByText("Printify SANDBOX (no real orders or charges)")).toBeVisible();
});
