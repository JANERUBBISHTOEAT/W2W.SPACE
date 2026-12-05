import { test, expect } from "@playwright/test";
import { build } from "esbuild";
import Redis from "ioredis";
import { fileURLToPath } from "node:url";
import { startApplication } from "../helpers.mjs";

for (const expire of [false, true]) test(`deletion in another tab invalidates a pending receive backup without publishing (${expire ? "expired" : "live"} share)`, async ({ page, context }) => {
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
        files: [{ name: filename, stream: () => new ReadableStream({
          start(controller) { window.finishLateBackup = () => controller.close(); },
          cancel() { window.finishLateBackup = () => {}; },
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
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: "other-entry", displayName: "untouched.txt", notes: "preserve", favorite: true });
    await expect(B.getByText("This file is not in this browser.")).toBeVisible();
    expect(await B.evaluate(id => new Promise((resolve, reject) => {
      const open = indexedDB.open("w2w.share-backups.v1");
      open.onsuccess = () => {
        const request = open.result.transaction("copies").objectStore("copies").get(`file:${id}`);
        request.onsuccess = () => { open.result.close(); resolve(request.result === undefined); };
        request.onerror = () => reject(request.error);
      };
      open.onerror = () => reject(open.error);
    }), hash)).toBe(true);
    expect(await redis.exists(shareKey)).toBe(expire ? 0 : 1);
    expect(unexpectedPublish).toBe(0);
  } finally {
    redis.disconnect();
    await app.stop();
  }
});
