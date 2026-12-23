import { expect, test } from "@playwright/test";
import { startApplication, createClient } from "../helpers.mjs";

test("navigation swaps head tags, preserves the tab title and isolates token requests", async ({ page }) => {
  const app = await startApplication();
  try {
    const external = [];
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin === app.baseURL || ["blob:", "data:"].includes(url.protocol)) return route.continue();
      external.push(url.hostname);
      return route.abort();
    });
    const canonical = page.locator('head link[rel="canonical"]');
    const robots = page.locator('head meta[name="robots"]');
    async function checkHome() {
      await expect(canonical).toHaveCount(1);
      await expect(canonical).toHaveAttribute("href", "https://w2w.space/");
      await expect(robots).toHaveCount(0);
    }
    async function checkPrivate() {
      await expect(canonical).toHaveCount(0);
      await expect(robots).toHaveCount(1);
      await expect(robots).toHaveAttribute("content", "noindex, nofollow");
    }
    const get = createClient(app.baseURL);
    const hash = "d".repeat(40);
    const file = await get("/api/new/token", { intent: "acquireToken", magnet: "magnet:?xt=urn:btih:" + hash });
    const { token } = await file.json();
    // Exercise the real redirect and the client's pinned lookup without starting P2P.
    await page.route("**/api/new/token", route => route.fulfill({ json: { type: null } }));
    const lookup = page.waitForRequest(req => req.url() === app.baseURL + "/api/new/token");
    await page.goto(app.baseURL + "/token/" + token);
    const fields = new URLSearchParams((await lookup).postData());
    expect(fields.get("expectedShareId")).toBe(hash);
    expect(fields.get("token")).toBe(token);
    await checkPrivate();
    expect(external).not.toContain("api.visitorbadge.io");

    const saved = await page.request.post(app.baseURL + "/api/new/text", {
      data: { intent: "restore", content: "Local title" },
    });
    const text = await saved.json();
    const accessFinished = page.waitForEvent("requestfinished", request =>
      request.url() === app.baseURL + "/texts/" + text.id + ".data" &&
      request.method() === "POST" && request.postData() === "intent=access");
    await page.goto(app.baseURL + "/token/" + text.token);
    await accessFinished;
    await expect(page).toHaveTitle("Local title");
    await checkPrivate();
    await page.locator('#sidebar a[href="/"]').click();
    await checkHome();
    await page.locator(".sidebar-new-form button").click();
    await checkPrivate();
    await page.goBack();
    await checkHome();
    await page.goForward();
    await checkPrivate();
    await page.goto(app.baseURL + "/token/invalid");
    await expect(page.getByRole("heading", { name: "Invalid or expired token" })).toBeVisible();
    await checkPrivate();
    await page.getByText("Try another token").click();
    await checkHome();
  } finally { await app.stop(); }
});
