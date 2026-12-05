import { test, expect } from "@playwright/test";
import { build } from "esbuild";
import Redis from "ioredis";
import { fileURLToPath } from "node:url";
import { startApplication } from "../helpers.mjs";

for (const expire of [false, true]) test(`late backup restores only its side entry without publishing (${expire ? "expired" : "live"} share)`, async ({ page, context }, testInfo) => {
  const app = await startApplication();
  const redis = new Redis({ ...app.redis, lazyConnect: true });
  try {
    const B = await context.newPage();
    const hash = (expire ? "b" : "a").repeat(40);
    const filename = "writeback-fixture.txt";
    const shareKey = `w2w:v2:share:file:${hash}`;
    const published = await (await context.request.post(app.baseURL + "/api/new/token", {
      form: { intent: "acquireToken", magnet: `magnet:?xt=urn:btih:${hash}`, filename, filesize: "12", filetype: "text/plain" },
    })).json();
    expect(published.share.id).toBe(hash);
    await context.route("**/*", route => route.request().url().startsWith(app.baseURL) ? route.continue() : route.abort());
    const url = app.baseURL + "/files/" + hash;
    let unexpectedPublish = 0;
    context.on("request", request => {
      if (request.method() === "POST" && /intent(?:=|[^\S\r\n]*")publish|acquireToken/.test(request.postData() ?? "")) unexpectedPublish += 1;
    });
    const { outputFiles } = await build({
      entryPoints: [fileURLToPath(new URL("../../app/utils/webtorrent.client.ts", import.meta.url))],
      bundle: true, platform: "browser", globalName: "fixtureTorrent", write: false, external: ["webtorrent"],
    });
    await page.goto(url);
    await expect(page.getByRole("heading", { name: filename })).toBeVisible();
    await B.goto(url);
    await expect(B.getByRole("heading", { name: filename })).toBeVisible();
    await B.addScriptTag({ content: outputFiles[0].text });
    await B.evaluate(({ hash, filename }) => {
      window.lateBackup = window.fixtureTorrent.rememberTorrentBackup({
        done: true, infoHash: hash, name: filename,
        files: [{ name: filename, blob: () => new Promise(resolve => {
          window.finishLateBackup = () => resolve(new Blob(["late content"]));
        }) }],
      });
    }, { hash, filename });
    await B.waitForFunction(() => typeof window.finishLateBackup === "function");
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await page.getByRole("button", { name: "Yes, delete it!" }).click();
    await expect(page).toHaveURL(app.baseURL + "/");
    await expect(B.getByText("This file is not in this browser.")).toBeVisible();
    if (expire) {
      await redis.pexpire(shareKey, 1);
      await expect.poll(() => redis.exists(shareKey)).toBe(0);
    }
    await page.evaluate(() => {
      localStorage.setItem("w2w.files.v1", JSON.stringify([{
        id: "other-entry", displayName: "untouched.txt", notes: "preserve", favorite: true,
        createdAt: "2026-12-04", direction: "receive",
      }]));
    });
    await B.evaluate(async () => { window.finishLateBackup(); await window.lateBackup; });
    const rows = await B.evaluate(() => JSON.parse(localStorage.getItem("w2w.files.v1")));
    expect(rows).toHaveLength(2);
    expect(rows.find(row => row.id === "other-entry")).toMatchObject({ displayName: "untouched.txt", notes: "preserve", favorite: true });
    expect(rows.filter(row => row.shareId === hash)).toHaveLength(1);
    if (expire) {
      await expect(B.getByRole("heading", { name: "Content Expired" })).toBeVisible();
      await expect(B.getByRole("button", { name: "Restore and share" })).toBeEnabled();
      await B.screenshot({ path: testInfo.outputPath("expired-writeback.png") });
    } else {
      await expect(B.getByRole("heading", { name: filename })).toBeVisible();
      await expect(B.getByText("#" + published.share.token, { exact: true })).toBeVisible();
    }
    expect(await redis.exists(shareKey)).toBe(expire ? 0 : 1);
    expect(unexpectedPublish).toBe(0);
  } finally {
    redis.disconnect();
    await app.stop();
  }
});
