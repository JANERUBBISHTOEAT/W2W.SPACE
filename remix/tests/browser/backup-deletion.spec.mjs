import { test, expect } from "@playwright/test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

test("permanent deletion wins over an already-started backup write in another tab", async ({ page, context }) => {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL("../../app/utils/share-backups.ts", import.meta.url))],
    bundle: true, platform: "browser", globalName: "testBackups", write: false,
  });
  const origin = "http://w2w-backup-regression.test/";
  await context.route(origin, route => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Local backup fixture</title>" }));
  const writer = await context.newPage();
  for (const tab of [page, writer]) {
    await tab.goto(origin);
    await tab.addScriptTag({ content: outputFiles[0].text });
  }

  await page.evaluate(async () => {
    localStorage.setItem("fixture:sidebar", "present");
    await window.testBackups.saveBackup("file", "fixture", {
      name: "sample.txt", entries: [{ name: "sample.txt", blob: new Blob(["original bytes"]) }],
    }, () => localStorage.getItem("fixture:sidebar") === "present");
  });
  await writer.evaluate(() => {
    // Pause the real storage operation before it can start its transaction.
    const open = indexedDB.open.bind(indexedDB);
    IDBFactory.prototype.open = (...args) => new Proxy(open(...args), {
      get(target, key) { return Reflect.get(target, key, target); },
      set(target, key, value) {
        if (key === "onsuccess") {
          target.onsuccess = () => { window.releaseBackup = () => value.call(target); };
        } else {
          target[key] = value;
        }
        return true;
      },
    });
    if (localStorage.getItem("fixture:sidebar")) {
      window.pendingBackup = window.testBackups.saveBackup("file", "fixture", {
        name: "sample.txt", entries: [{ name: "sample.txt", blob: new Blob(["stale bytes"]) }],
      }, () => localStorage.getItem("fixture:sidebar") === "present");
    }
  });
  await writer.waitForFunction(() => typeof window.releaseBackup === "function", null, { polling: 100 });
  await page.evaluate(async () => {
    await window.testBackups.takeFileBackup("fixture", () => localStorage.removeItem("fixture:sidebar"));
  });
  await writer.evaluate(async () => { window.releaseBackup(); await window.pendingBackup; });
  expect(await page.evaluate(() => localStorage.getItem("fixture:sidebar"))).toBeNull();
  expect(await page.evaluate(() => window.testBackups.getBackup("file", "fixture"))).toBeUndefined();

  // A deliberate new upload of the same bytes can create a new local copy.
  const result = await page.evaluate(async () => {
    const copy = { name: "sample.txt", entries: [{ name: "sample.txt", blob: new Blob(["fresh bytes"]) }] };
    localStorage.setItem("fixture:sidebar", "fresh");
    await window.testBackups.saveBackup("file", "fixture", copy, () => localStorage.getItem("fixture:sidebar") === "fresh");
    return (await window.testBackups.getBackup("file", "fixture"))?.entries[0].blob.text();
  });
  expect(result).toBe("fresh bytes");
});
