import { test, expect } from "@playwright/test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

for (const fallback of [false, true]) test(`two tabs keep all file and text entries (IndexedDB fallback: ${fallback})`, async ({ context, page }) => {
  const { outputFiles } = await build({
    stdin: {
      contents: 'export * as files from "./files.local.ts"; export * as texts from "./texts.local.ts";',
      resolveDir: fileURLToPath(new URL("../../app/utils", import.meta.url)),
    },
    bundle: true, platform: "browser", globalName: "historyFixture", write: false,
  });
  const url = "https://w2w-list.test/";
  await context.route(url, route => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Local history</title>" }));
  const tabs = [page, await context.newPage()];
  for (const tab of tabs) {
    await tab.goto(url);
    if (fallback) await tab.evaluate(() => Object.defineProperty(navigator, "locks", { value: undefined }));
    await tab.addScriptTag({ content: outputFiles[0].text });
  }
  await Promise.all(tabs.map((tab, index) => tab.evaluate(async index => {
    const { files, texts } = window.historyFixture;
    for (let i = 0; i < 60; i++) {
      const label = `tab-${index}-item-${i}`;
      await Promise.all([
        files.createLocalFile({ displayName: label }),
        texts.rememberText({ id: crypto.randomUUID(), title: label, token: "7", revision: 1, lastAccessedAt: new Date().toISOString() }),
      ]);
    }
  }, index)));
  for (const tab of tabs) {
    const lists = await tab.evaluate(() => [
      window.historyFixture.files.listLocalFiles().map(row => row.displayName),
      window.historyFixture.texts.listLocalTexts().map(row => row.title),
    ]);
    const expected = [0, 1].flatMap(index => Array.from({ length: 60 }, (_, i) => `tab-${index}-item-${i}`)).sort();
    for (const list of lists) expect(list.sort()).toEqual(expected);
  }
});
