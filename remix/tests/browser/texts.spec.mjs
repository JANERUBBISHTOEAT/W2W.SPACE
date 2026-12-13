import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { test as base, expect } from "@playwright/test";
import Redis from "ioredis";
import { startApplication } from "../helpers.mjs";

const historyKey = "w2w.texts.v1";
const test = base.extend({
  application: [async ({ browserName }, use) => {
    expect(browserName).toBe("chromium");
    const application = await startApplication();
    try { await use(application); } finally { await application.stop(); }
  }, { scope: "worker" }],
  redis: async ({ application }, use) => {
    const redis = new Redis({ host: application.redis.host, port: application.redis.port });
    try { await use(redis); } finally { await redis.quit(); }
  },
});

async function localEditorAssets(context, application) {
  const origin = new URL(application.baseURL).origin;
  await context.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin === origin || ["blob:", "data:"].includes(url.protocol)) return route.continue();
    return route.abort();
  });
}

async function editorReady(page) {
  await expect(page.locator(".monaco-editor")).toBeVisible({ timeout: 20000 });
  await page.waitForFunction(() => globalThis.monaco?.editor?.getEditors().length === 1);
}

async function createText(page, application) {
  await page.goto(application.baseURL + "/new");
  await page.getByRole("button", { name: /New Text/ }).click();
  await expect(page).toHaveURL(/\/texts\/[a-f\d-]{36}$/);
  await editorReady(page);
  await expect(page.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
  const path = new URL(page.url()).pathname;
  const token = await page.getByRole("textbox", { name: "Token", exact: true }).inputValue();
  expect(token).toMatch(/^\d{1,6}$/);
  return { path, id: path.split("/").pop(), token };
}

async function setContent(page, content) {
  await page.evaluate(value => globalThis.monaco.editor.getEditors()[0].setValue(value), content);
  await expect.poll(() => page.evaluate(() => globalThis.monaco.editor.getEditors()[0].getValue())).toBe(content);
}

async function editAnotherDraft(page, content) {
  await page.getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("button", { name: /New Text/ }).click();
  await editorReady(page);
  await setContent(page, content);
  return page.url();
}

async function publishWhileEditingElsewhere(page, publish) {
  let release;
  const paused = new Promise(resolve => { release = resolve; });
  let published;
  await page.route("**/api/new/text", async route => {
    const response = await route.fetch();
    published = await response.json();
    await paused;
    await route.fulfill({ response });
  }, { times: 1 });
  let editingURL;
  const draft = "Unsaved words in a different editor";
  try {
    await publish.click();
    await expect.poll(() => published?.id).toBeTruthy();
    editingURL = await editAnotherDraft(page, draft);
  } finally { release(); }
  const open = page.getByRole("button", { name: "Open new share", exact: true });
  await expect(open).toBeVisible();
  await expect(page).toHaveURL(editingURL);
  expect(await page.evaluate(() => globalThis.monaco.editor.getEditors()[0].getValue())).toBe(draft);
  return { open, published };
}

async function history(page) {
  return page.evaluate(key => JSON.parse(localStorage.getItem(key) || "[]"), historyKey);
}

async function storedTextBackup(page, id) {
  return page.evaluate(key => new Promise((resolve, reject) => {
    const db = indexedDB.open("w2w.share-backups.v1", 1);
    db.onupgradeneeded = () => db.result.createObjectStore("copies");
    db.onerror = () => reject(db.error);
    db.onsuccess = () => {
      const tx = db.result.transaction("copies");
      const row = tx.objectStore("copies").get(`text-copy:${key}`);
      tx.oncomplete = () => { db.result.close(); resolve(row.result); };
      tx.onabort = () => { db.result.close(); reject(tx.error); };
    };
  }), id);
}

async function delayFirstBackupOpen(page) {
  await page.addInitScript(() => {
    const open = indexedDB.open.bind(indexedDB);
    let hooked = false;
    IDBFactory.prototype.open = (...args) => {
      const request = open(...args);
      if (hooked || args[0] !== "w2w.share-backups.v1") return request;
      hooked = true;
      return new Proxy(request, {
        get(target, key) { return Reflect.get(target, key, target); },
        set(target, key, value) {
          if (key === "onsuccess") target.onsuccess = () => {
            window.runWriteback = () => new Promise(resolve => {
              const db = target.result;
              const close = db.close.bind(db);
              db.close = () => { close(); setTimeout(resolve, 0); };
              value.call(target);
            });
          };
          else target[key] = value;
          return true;
        },
      });
    };
  });
}

const textLink = (page, text) => page.locator(`#sidebar nav a[href="${text.path}"]`);

test.beforeEach(async ({ context, application }) => {
  test.setTimeout(60000);
  await localEditorAssets(context, application);
});

test("a text lookup stays available after filtering and respects navigation to another editor", async ({ page, application }) => {
  const other = await createText(page, application);
  await setContent(page, "My other text");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(textLink(page, other)).toBeVisible();
  const created = await page.request.post(application.baseURL + "/api/new/text", {
    data: { intent: "restore", content: "The shared text" },
  });
  expect(created.status()).toBe(201);
  const found = await created.json();
  const foundURL = `${application.baseURL}/texts/${found.id}`;
  const open = page.getByRole("link", { name: "Open shared text" });
  async function startLookup() {
    await page.goto(application.baseURL + "/");
    let lookup;
    await page.route("**/api/new/token", route => { lookup = route; }, { times: 1 });
    const input = page.getByRole("textbox", { name: "Share token" });
    await input.fill(found.token);
    await input.press("Enter");
    await expect.poll(() => !!lookup).toBe(true);
    const response = await lookup.fetch();
    expect(await response.json()).toMatchObject({ type: "text", textId: found.id });
    await expect(input).toHaveAttribute("aria-busy", "true");
    return () => lookup.fulfill({ response });
  }

  const showFilteredResult = await startLookup();
  await page.getByRole("searchbox", { name: "Search files" }).fill("notes");
  const filteredURL = application.baseURL + "/";
  await expect(page.getByRole("searchbox", { name: "Search files" })).toHaveValue("notes");
  await expect(page).toHaveURL(filteredURL);
  await showFilteredResult();
  await expect(open).toBeVisible();
  await expect(page.getByRole("button", { name: "Receive", exact: true })).toBeEnabled();
  await expect(page.locator("#token-input-hint")).toHaveText("Open shared text");
  await expect(page).toHaveURL(filteredURL);
  await open.click();
  await expect(page).toHaveURL(foundURL);

  const showResultWhileLeaving = await startLookup();
  let releaseLoader, markLoaderStarted;
  const pausedLoader = new Promise(resolve => { releaseLoader = resolve; });
  const loaderStarted = new Promise(resolve => { markLoaderStarted = resolve; });
  await page.route(application.baseURL + other.path + ".data*", async route => {
    const response = await route.fetch();
    markLoaderStarted();
    await pausedLoader;
    await route.fulfill({ response });
  });
  await textLink(page, other).click();
  await loaderStarted;
  try {
    await showResultWhileLeaving();
    await expect(open).toBeVisible();
  } finally {
    releaseLoader();
  }
  await expect(page).toHaveURL(application.baseURL + other.path);
  await editorReady(page);
  expect(await page.evaluate(() => globalThis.monaco.editor.getEditors()[0].getValue())).toBe("My other text");

  await page.goto(application.baseURL + "/?token=" + found.token);
  await expect(page).toHaveURL(foundURL);
});

test("Cancel removes a new text and releases its token without creating history", async ({ page, application, redis }, testInfo) => {
  const text = await createText(page, application);
  const draftScreenshot = testInfo.outputPath("new-text-draft.png");
  await page.screenshot({ path: draftScreenshot, fullPage: true });
  await testInfo.attach("new-text-draft", { path: draftScreenshot, contentType: "image/png" });
  expect(await redis.exists(`w2w:v2:share:text:${text.id}`, `w2w:v2:token:${text.token}`)).toBe(2);
  await setContent(page, "This unsaved text should be discarded.");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page).toHaveURL(application.baseURL + "/");
  expect(await redis.exists(`w2w:v2:share:text:${text.id}`, `w2w:v2:token:${text.token}`)).toBe(0);
  const lookup = await page.request.post(application.baseURL + "/api/new/token", {
    form: { intent: "acquireMagnet", token: text.token },
  });
  expect((await lookup.json()).type).toBeNull();
  expect(await history(page)).toEqual([]);
  await expect(textLink(page, text)).toHaveCount(0);
});

test("Save and Ctrl+S keep one browser-local sidebar entry that survives ordinary navigation and reload", async ({ page, context, browser, application, redis }, testInfo) => {
  const text = await createText(page, application);
  const firstContent = "# Saved browser note\nFirst saved content.";
  await setContent(page, firstContent);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(textLink(page, text)).toContainText(`Saved browser note #${text.token}`);
  await expect(page.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
  await expect.poll(async () => (await history(page)).length).toBe(1);
  const firstRecord = (await history(page))[0];
  expect(firstRecord.id).toBe(text.id);
  expect(firstRecord.token).toBe(text.token);
  expect(firstRecord).not.toHaveProperty("content");
  const savedScreenshot = testInfo.outputPath("saved-text-sidebar.png");
  await page.screenshot({ path: savedScreenshot, fullPage: true });
  await testInfo.attach("saved-text-sidebar", { path: savedScreenshot, contentType: "image/png" });

  const updatedContent = "# Renamed browser note\nSaved through the keyboard shortcut.";
  await setContent(page, updatedContent);
  await page.evaluate(() => globalThis.monaco.editor.getEditors()[0].focus());
  await page.keyboard.press("Control+s");
  await expect(textLink(page, text)).toContainText(`Renamed browser note #${text.token}`);
  expect(await history(page)).toHaveLength(1);
  await page.goto(application.baseURL + "/");
  await expect(page).toHaveURL(application.baseURL + "/");
  const stored = JSON.parse(await redis.get(`w2w:v2:share:text:${text.id}`));
  expect(stored.content).toBe(updatedContent);
  expect(stored).not.toHaveProperty("draft");
  expect(JSON.parse(await redis.get(`w2w:v2:token:${text.token}`))).toEqual({ kind: "text", id: text.id });

  await page.reload();
  await expect(textLink(page, text)).toContainText("Renamed browser note");
  await textLink(page, text).click();
  await editorReady(page);
  expect(await page.evaluate(() => globalThis.monaco.editor.getEditors()[0].getValue())).toBe(updatedContent);
  await expect(page.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
  const secondTab = await context.newPage();
  await secondTab.goto(application.baseURL + "/");
  await expect(textLink(secondTab, text)).toContainText("Renamed browser note");
  await secondTab.close();

  const otherBrowser = await browser.newContext();
  try {
    await localEditorAssets(otherBrowser, application);
    const otherPage = await otherBrowser.newPage();
    await otherPage.goto(application.baseURL + "/");
    await expect(textLink(otherPage, text)).toHaveCount(0);
    expect(await history(otherPage)).toEqual([]);
  } finally { await otherBrowser.close(); }
});

test("the standalone editor keeps its contents only in the current view", async ({ page, context, application }) => {
  const marker = "ephemeral-editor-sample-817";
  const requests = [];
  page.on("request", req => requests.push(req.url(), req.postData() || ""));
  await page.addInitScript(() => {
    window.editorStorageWrites = [];
    for (const [prototype, names] of [[Storage.prototype, ["setItem"]], [IDBObjectStore.prototype, ["put", "add"]]]) {
      for (const name of names) {
        const original = prototype[name];
        prototype[name] = function (...args) {
          window.editorStorageWrites.push(JSON.stringify(args));
          return original.apply(this, args);
        };
      }
    }
  });
  await page.goto(application.baseURL + "/text-editor");
  await editorReady(page);
  await setContent(page, marker + "\nsecond line\n");
  await expect(page.locator("#text-editor-footer")).toContainText("Lines: 3");
  await setContent(page, marker);
  await expect(page.locator("#text-editor-footer")).toContainText("Lines: 1");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(() => globalThis.monaco.editor.getEditors()[0].focus());
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("ControlOrMeta+c");
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(marker);
  await page.keyboard.press("Control+s");
  await expect(page.getByRole("button", { name: /Save/ })).toHaveCount(0);
  await expect(page.getByText(/saved successfully/i)).toHaveCount(0);
  expect((await page.evaluate(() => window.editorStorageWrites)).join(" ")).not.toContain(marker);
  await page.reload();
  await editorReady(page);
  expect(await page.evaluate(() => globalThis.monaco.editor.getEditors()[0].getValue())).not.toContain(marker);
  expect(requests.join(" ")).not.toContain(marker);
  expect(application.diagnostics()).not.toContain(marker);
});

test("an offline save keeps the body and title editable and retries through Save", async ({ page, context, application, redis }, testInfo) => {
  const text = await createText(page, application);
  const save = page.getByRole("button", { name: "Save", exact: true });
  await setContent(page, "Saved before disconnect");
  await save.click();
  await expect.poll(() => storedTextBackup(page, text.id)).toMatchObject({ content: "Saved before disconnect" });
  const title = page.getByRole("textbox", { name: "Text filename" });
  await title.fill("Offline title");
  await setContent(page, "Unsent changes");
  await context.setOffline(true);
  try {
    await save.click();
    await expect(page.getByText(/Could not reach the server/)).toBeVisible();
    await expect(save).toBeEnabled();
    await expect(title).toHaveValue("Offline title");
    expect(await page.evaluate(() => globalThis.monaco.editor.getEditors()[0].getValue())).toBe("Unsent changes");
    expect((await storedTextBackup(page, text.id)).content).toBe("Saved before disconnect");
    expect(JSON.parse(await redis.get(`w2w:v2:share:text:${text.id}`)).content).toBe("Saved before disconnect");
    await page.screenshot({ path: testInfo.outputPath("w2w-offline-editor.png") });
  } finally { await context.setOffline(false); }
  await save.click();
  await expect.poll(() => storedTextBackup(page, text.id)).toMatchObject({ title: "Offline title", content: "Unsent changes" });
  expect(JSON.parse(await redis.get(`w2w:v2:share:text:${text.id}`)).content).toBe("Unsent changes");
});

test("disconnection during save revalidation keeps an editable buffer", async ({ page, application, redis }) => {
  const text = await createText(page, application);
  const content = "Confirmed body while reloading failed";
  await setContent(page, content);
  await page.route("**/texts/*.data*", route =>
    route.request().method() === "GET" ? route.abort("internetdisconnected") : route.continue());
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("alert", { name: "Refresh failed" })).toBeVisible();
  expect(await page.evaluate(() => globalThis.monaco.editor.getEditors()[0].getValue())).toBe(content);
  expect(JSON.parse(await redis.get(`w2w:v2:share:text:${text.id}`)).content).toBe(content);
  await page.unroute("**/texts/*.data*");
  await page.getByRole("button", { name: "Retry loading" }).click();
  await expect(page.getByRole("alert", { name: "Refresh failed" })).toHaveCount(0);
  await expect.poll(() => storedTextBackup(page, text.id)).toMatchObject({ content });
  await setContent(page, "Edited after reconnect");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => storedTextBackup(page, text.id)).toMatchObject({ content: "Edited after reconnect" });
});

test("metadata-only saves retain a newer body and conflicting body saves retain both versions", async ({ page, context, application, redis }) => {
  const text = await createText(page, application);
  const key = `w2w:v2:share:text:${text.id}`;
  const save = (tab) => tab.getByRole("button", { name: "Save", exact: true }).click();
  const body = (tab) => tab.evaluate(() => globalThis.monaco.editor.getEditors()[0].getValue());
  const stored = async () => JSON.parse(await redis.get(key));
  await setContent(page, "First body");
  await save(page);
  await expect(textLink(page, text)).toContainText("First body");
  const second = await context.newPage();
  await second.goto(application.baseURL + text.path);
  await editorReady(second);
  await setContent(page, "New body from the first tab");
  await save(page);
  await expect.poll(async () => (await stored()).content).toBe("New body from the first tab");
  await second.getByRole("textbox", { name: "Text filename" }).fill("New title from the second tab");
  await save(second);
  await expect.poll(stored).toMatchObject({ content: "New body from the first tab", title: "New title from the second tab" });
  await expect.poll(() => body(second)).toBe("New body from the first tab");

  await setContent(second, "Unsaved second tab edits");
  await setContent(page, "Another confirmed save");
  await save(page);
  await expect.poll(async () => (await stored()).content).toBe("Another confirmed save");
  await save(second);
  const conflict = second.getByRole("alert", { name: "Text save conflict", exact: true });
  await expect(conflict).toBeVisible();
  await expect(conflict).toContainText("Someone else saved a newer version");
  expect(await body(second)).toBe("Unsaved second tab edits");
  expect((await stored()).content).toBe("Another confirmed save");
  await conflict.getByRole("button", { name: "Load latest body" }).click();
  await expect.poll(() => body(second)).toBe("Another confirmed save");
  await second.close();
});

test("an expired save keeps unsaved edits available for copying or publishing a new share", async ({ page, application, redis }) => {
  const text = await createText(page, application);
  await setContent(page, "# A text that expires before Save");
  await page.getByRole("textbox", { name: "Text filename" }).fill("Offline draft");
  // Exercise the actual server's expiry failure, not a mocked action response.
  await redis.del(`w2w:v2:share:text:${text.id}`, `w2w:v2:token:${text.token}`);
  const response = page.waitForResponse(response => response.request().method() === "POST"
    && new URL(response.url()).pathname === text.path + ".data"
    && response.request().postData()?.includes("save"));
  await page.getByRole("button", { name: "Save", exact: true }).click();
  expect((await response).status()).toBe(404);
  await expect(page.getByRole("heading", { name: "Content Expired", exact: true })).toBeVisible();
  expect(await history(page)).toEqual([]);
  await expect(textLink(page, text)).toHaveCount(0);
  expect(await redis.exists(`w2w:v2:share:text:${text.id}`)).toBe(0);
  const unsaved = page.getByRole("textbox", { name: "Unsaved text" });
  await expect(unsaved).toHaveValue("# A text that expires before Save");
  await page.route("**/api/new/text", route => route.fulfill({ status: 503 }));
  const publish = page.getByRole("button", { name: "Save as new share" });
  await publish.click();
  await expect(page.getByText(/Could not publish your edits/)).toBeVisible();
  await expect(unsaved).toHaveValue("# A text that expires before Save");
  await page.unroute("**/api/new/text");
  const { open, published } = await publishWhileEditingElsewhere(page, publish);
  await page.locator("[data-sonner-toast]").filter({ has: open })
    .locator("[data-title]").click();
  await expect(open).toHaveCount(0);
  const publishedPath = "/texts/" + published.id;
  const link = textLink(page, { path: publishedPath });
  await expect(link).toContainText("Offline draft");
  await expect.poll(() => storedTextBackup(page, published.id)).toMatchObject({
    title: "Offline draft", content: "# A text that expires before Save", revision: published.revision,
  });
  await link.click();
  await expect(page).toHaveURL(application.baseURL + publishedPath);
  await editorReady(page);
  await expect(page.getByRole("textbox", { name: "Text filename" })).toHaveValue("Offline draft");
  expect(await page.evaluate(() => globalThis.monaco.editor.getEditors()[0].getValue())).toBe("# A text that expires before Save");
  expect(await redis.exists(`w2w:v2:share:text:${text.id}`)).toBe(0);
});

test("a stale creator's Cancel cannot delete text saved in another tab", async ({ page, context, application, redis }) => {
  const text = await createText(page, application);
  const reader = await context.newPage();
  await reader.goto(application.baseURL + text.path);
  await editorReady(reader);
  await setContent(reader, "# Saved from another tab\nKeep this shared content.");
  await reader.getByRole("button", { name: "Save", exact: true }).click();
  await expect(textLink(reader, text)).toContainText("Saved from another tab");
  // The creator still has its original draft loader snapshot.
  await expect(page.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page).toHaveURL(application.baseURL + "/");
  const stored = JSON.parse(await redis.get(`w2w:v2:share:text:${text.id}`));
  expect(stored.content).toContain("Keep this shared content.");
  expect(stored).not.toHaveProperty("draft");
  expect(JSON.parse(await redis.get(`w2w:v2:token:${text.token}`))).toEqual({ kind: "text", id: text.id });
  await expect(textLink(page, text)).toContainText("Saved from another tab");
  await reader.close();
});

test("rename in the filename field keeps the text, URL and token", async ({ page, application, redis }, testInfo) => {
  const text = await createText(page, application);
  const content = "# Original heading\n\nThe body stays exactly the same.";
  await setContent(page, content);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(textLink(page, text)).toContainText("Original heading");

  const filename = page.getByRole("textbox", { name: "Text filename" });
  await filename.fill("ECE WEB PRE");
  await filename.press("Control+s");
  await expect(textLink(page, text)).toContainText(`ECE WEB PRE #${text.token}`);
  const stored = JSON.parse(await redis.get(`w2w:v2:share:text:${text.id}`));
  expect(stored).toMatchObject({ id: text.id, token: text.token, title: "ECE WEB PRE", content });

  await page.reload();
  await editorReady(page);
  await expect(filename).toHaveValue("ECE WEB PRE");
  await expect(page.getByRole("textbox", { name: "Token", exact: true })).toHaveValue(text.token);
  await expect(page).toHaveURL(application.baseURL + text.path);
  expect(await page.evaluate(() => globalThis.monaco.editor.getEditors()[0].getValue())).toBe(content);
  const screenshot = testInfo.outputPath("w2w-renamed-text.png");
  await page.screenshot({ path: screenshot });
  await testInfo.attach("renamed and reloaded", { path: screenshot, contentType: "image/png" });
});

test("the saved editor format travels with the share and Delete only removes personal history", async ({ page, browser, application, redis }, testInfo) => {
  // Existing saved shares predate the language field. Reopen their original UUID URL.
  const created = await page.request.post(application.baseURL + "/api/new/text", { maxRedirects: 0 });
  expect(created.status()).toBe(302);
  const path = created.headers().location;
  const text = { path, id: path.split("/").pop() };
  const legacy = await page.request.post(application.baseURL + path, { form: {
    intent: "save", content: "const count: number = 42;",
  } });
  expect(legacy.ok()).toBe(true);
  const original = JSON.parse(await redis.get(`w2w:v2:share:text:${text.id}`));
  text.token = original.token;
  expect(original).not.toHaveProperty("language");
  expect(original).not.toHaveProperty("draft");
  await page.goto(application.baseURL + path);
  await editorReady(page);
  const format = page.getByRole("combobox", { name: "Select programming language" });
  await expect(format).toHaveText("Markdown");
  expect(await page.evaluate(() => globalThis.monaco.editor.getEditors()[0].getModel().getLanguageId())).toBe("markdown");
  await page.getByRole("textbox", { name: "Text filename" }).fill("Demo TypeScript");
  await format.press("Space");
  await expect(page.getByRole("listbox")).toBeVisible();
  await expect(page.getByRole("option", { name: "Markdown", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("option", { name: "JavaScript", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("option", { name: "TypeScript", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(format).toHaveText("TypeScript");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(textLink(page, text)).toContainText("Demo TypeScript");

  const other = await browser.newContext();
  try {
    await localEditorAssets(other, application);
    const reader = await other.newPage();
    await reader.goto(application.baseURL + text.path);
    await editorReady(reader);
    await expect(reader.getByRole("combobox", { name: "Select programming language" })).toHaveText("TypeScript");
    expect(await reader.evaluate(() => globalThis.monaco.editor.getEditors()[0].getModel().getLanguageId())).toBe("typescript");
    const stored = JSON.parse(await redis.get(`w2w:v2:share:text:${text.id}`));
    await expect(page.getByText("Saved successfully", { exact: true })).toBeHidden({ timeout: 8000 });
    await page.screenshot({ path: testInfo.outputPath("w2w-synced-format-delete.png") });
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(page).toHaveURL(application.baseURL + "/");
    await expect(textLink(page, text)).toHaveCount(0);
    expect(await history(page)).toEqual([]);
    expect(JSON.parse(await redis.get(`w2w:v2:share:text:${text.id}`))).toEqual(stored);
    expect(await redis.exists(`w2w:v2:token:${text.token}`)).toBe(1);
    expect(new URL(reader.url()).pathname).toBe(text.path);
    await reader.reload();
    await editorReady(reader);
    await expect(reader.getByRole("combobox", { name: "Select programming language" })).toHaveText("TypeScript");
    expect(await reader.evaluate(() => globalThis.monaco.editor.getEditors()[0].getValue())).toBe("const count: number = 42;");
  } finally { await other.close(); }
});

test("expired text stays in personal history until explicitly removed, even if deletion finishes in another editor", async ({ page, context, application, redis }, testInfo) => {
  const text = await createText(page, application);
  await setContent(page, "# Expiry fixture");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(textLink(page, text)).toBeVisible();
  await expect.poll(() => storedTextBackup(page, text.id)).toMatchObject({ content: "# Expiry fixture" });
  const key = `w2w:v2:share:text:${text.id}`;
  const token = `w2w:v2:token:${text.token}`;
  await redis.pexpire(key, 8000);
  await redis.pexpire(token, 8000);
  const status = await page.request.post(application.baseURL + "/api/texts/status", { data: { ids: [text.id] } });
  expect(await status.json()).toEqual({ missing: [] });
  expect(await redis.pttl(key)).toBeLessThanOrEqual(8000);
  expect(await redis.del(key, token)).toBe(2);

  const checkUrl = "**/api/texts/status";
  await page.route(checkUrl, route => route.fulfill({ status: 503, json: { error: "Temporarily unavailable" } }));
  const offline = page.waitForResponse(response => new URL(response.url()).pathname === "/api/texts/status");
  await page.goto(application.baseURL + "/");
  expect((await offline).status()).toBe(503);
  await expect(textLink(page, text)).toBeVisible();
  await page.unroute(checkUrl);
  await page.reload();
  await expect(textLink(page, text)).toHaveAccessibleName(/expired/i);
  expect((await history(page))[0].status).toBe("expired");
  await textLink(page, text).click();
  await expect(page.getByRole("heading", { name: "Content Expired" })).toBeVisible();
  await expect(page.locator(".deleted-share-name")).toHaveText("Expiry fixture");
  await expect(page.locator(".deleted-share p")).toHaveCount(1);
  await expect(page.locator(".deleted-share .fa-trash")).toBeVisible();
  await expect(page.locator(".monaco-editor")).toHaveCount(0);
  await expect(textLink(page, text)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("w2w-expired-text-kept.png") });
  const holder = await context.newPage();
  let draftURL;
  const draft = "My unsaved words while another text is being removed";
  try {
    await holder.goto(application.baseURL + "/");
    await holder.evaluate(id => new Promise((resolve, reject) => {
      const open = indexedDB.open("w2w.share-backups.v1", 1);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const tx = open.result.transaction("copies", "readwrite");
        const store = tx.objectStore("copies");
        tx.onabort = () => reject(tx.error);
        // Each request queues the next one before the transaction can commit.
        // Closing this tab releases the lock and lets the pending delete run.
        const key = `text-copy:${id}`;
        function keepLocked() {
          store.getKey(key).onsuccess = keepLocked;
        }
        store.getKey(key).onsuccess = () => { keepLocked(); resolve(); };
      };
    }), text.id);
    const remove = page.getByRole("button", { name: "Delete Permanently" });
    await remove.click();
    await expect(remove).toBeDisabled();
    draftURL = await editAnotherDraft(page, draft);
    expect((await history(page)).map(entry => entry.id)).toContain(text.id);
  } finally { await holder.close(); }

  await expect(page.getByText("Removed from your list and this browser.", { exact: true })).toBeVisible();
  await expect(page).toHaveURL(draftURL);
  await expect(textLink(page, text)).toHaveCount(0);
  expect(await history(page)).toEqual([]);
  expect(await storedTextBackup(page, text.id)).toBeUndefined();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const draftId = new URL(draftURL).pathname.split("/").pop();
  await expect.poll(() => storedTextBackup(page, draftId)).toMatchObject({ content: draft });
});

test.describe("text format on touch screens", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("shows a styled menu with touch-size options and no native picker", async ({ page, application }, testInfo) => {
    await createText(page, application);
    const format = page.getByRole("combobox", { name: "Select programming language" });
    expect(await format.evaluate(element => element.tagName)).toBe("BUTTON");
    await format.tap();
    const menu = page.getByRole("listbox");
    await expect(menu).toBeVisible();
    const bounds = await menu.boundingBox();
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
    const option = page.getByRole("option", { name: "JavaScript", exact: true });
    expect((await option.boundingBox()).height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: testInfo.outputPath("w2w-format-menu-mobile.png") });
    await option.tap();
    await expect(format).toHaveText("JavaScript");
  });
});

test("the original Deleted page and expired file records share one view", async ({ page, application, redis }, testInfo) => {
  await page.goto(application.baseURL + "/deleted");
  await expect(page.locator(".deleted-share").getByRole("heading", { name: "Content Expired" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete Permanently" })).toHaveCount(0);

  const id = "f7".repeat(20);
  const path = `/files/${id}`;
  const response = await page.request.post(application.baseURL + "/api/files", {
    form: { intent: "publish", magnet: `magnet:?xt=urn:btih:${id}`, filename: "Expired example.txt", filesize: "12" },
  });
  expect(response.ok()).toBe(true);
  const { share } = await response.json();
  await page.evaluate(value => localStorage.setItem("w2w.files.v1", JSON.stringify([value])), {
    id, shareId: id, share, displayName: "Expired example.txt", notes: "Personal fixture",
    favorite: false, createdAt: new Date().toISOString(), direction: "receive",
  });
  await page.goto(application.baseURL + path);
  await expect(page.getByRole("button", { name: "Seed" })).toBeVisible();
  // Seed is available from cached history. Receive appears after the access request renews the share.
  await expect(page.getByRole("button", { name: "Receive file" })).toBeVisible();

  const key = `w2w:v2:share:file:${id}`;
  expect(await redis.del(key)).toBe(1);
  await page.reload();
  const sidebarFile = page.locator(`#sidebar nav a[href="${path}"]`);
  await expect(sidebarFile).toHaveAccessibleName(/expired/i);
  const expired = page.locator(".deleted-share");
  await expect(expired.getByRole("heading", { name: "Content Expired" })).toBeVisible();
  await expect(page).toHaveTitle("Expired example.txt");
  await expect(expired.locator(".deleted-share-name")).toHaveText("Expired example.txt");
  await expect(expired.locator("p")).toHaveCount(1);
  await expect(expired.locator(".fa-trash")).toBeVisible();
  await expect(page.getByRole("button", { name: "Seed" })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("w2w-expired-file.png") });
  await expired.getByRole("button", { name: "Delete Permanently" }).click();
  await expect(page).toHaveURL(application.baseURL + "/");
  await expect(sidebarFile).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Undo" })).toHaveCount(0);

  await page.goto(application.baseURL + path);
  await expect(expired.getByRole("heading", { name: "Content Expired" })).toBeVisible();
  await expect(expired.locator(".deleted-share-name")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Delete Permanently" })).toHaveCount(0);
});

test("an expired saved text is restored in a new share after browser reload", async ({ page, application, redis }, testInfo) => {
  const text = await createText(page, application);
  await setContent(page, "const backup = 'local';");
  await page.getByRole("textbox", { name: "Text filename" }).fill("A recoverable note");
  await page.getByRole("combobox", { name: "Select programming language" }).click();
  await page.getByRole("option", { name: "JavaScript", exact: true }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(textLink(page, text)).toContainText("A recoverable note");
  await expect.poll(() => storedTextBackup(page, text.id)).toMatchObject({
    content: "const backup = 'local';", title: "A recoverable note", language: "javascript",
  });
  await expect(page).toHaveTitle("A recoverable note");
  const key = `w2w:v2:share:text:${text.id}`;
  expect(await redis.del(key)).toBe(1);
  await page.reload();
  const restore = page.getByRole("button", { name: "Restore and share" });
  await expect(restore).toBeEnabled();
  await expect(page).toHaveTitle("A recoverable note");
  await page.screenshot({ path: testInfo.outputPath("w2w-expired-text-recovery.png") });
  await page.route("**/api/new/text", route => route.fulfill({ status: 503 }));
  await restore.click();
  await expect(page.getByText("Could not republish this text. Your copy was kept.")).toBeVisible();
  await expect(restore).toBeEnabled();
  await page.unroute("**/api/new/text");
  const { open, published } = await publishWhileEditingElsewhere(page, restore);
  await open.click();
  await expect(page).toHaveURL(application.baseURL + "/texts/" + published.id);
  await editorReady(page);
  const restored = (await history(page))[0];
  expect(restored.id).not.toBe(text.id);
  expect((await history(page))).toHaveLength(1);
  expect(JSON.parse(await redis.get(`w2w:v2:share:text:${restored.id}`))).toMatchObject({
    title: "A recoverable note", content: "const backup = 'local';", language: "javascript",
  });
  await expect.poll(() => storedTextBackup(page, restored.id)).toMatchObject({ content: "const backup = 'local';" });
  expect(await redis.del(`w2w:v2:share:text:${restored.id}`)).toBe(1);
  await page.reload();
  await expect(restore).toBeEnabled();
  await page.getByRole("button", { name: "Delete Permanently" }).click();
  await expect(page).toHaveURL(application.baseURL + "/");
  expect(await history(page)).toEqual([]);
  await expect(page).toHaveTitle("W2W");
  expect(await storedTextBackup(page, restored.id)).toBeUndefined();
});

test("save notifications dismiss from their body without a visible close icon and preserve actions", async ({ page, context, application, redis }, testInfo) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const text = await createText(page, application);
  const save = page.getByRole("button", { name: "Save", exact: true });
  const notice = page.locator('[data-sonner-toast][data-removed="false"]').filter({ hasText: "Saved successfully" });
  for (let i = 1; i <= 3; i++) {
    await setContent(page, `save ${i}`);
    await save.click();
    await expect.poll(async () => JSON.parse(await redis.get(`w2w:v2:share:text:${text.id}`)).content).toBe(`save ${i}`);
    await expect(notice).toHaveCount(1);
    await expect(notice).toBeVisible();
  }
  const dismiss = notice.getByRole("button", { name: "Dismiss notification" });
  await expect(dismiss).toHaveCSS("opacity", "0");
  await expect(dismiss).toHaveCSS("pointer-events", "none");
  await notice.screenshot({ path: testInfo.outputPath("w2w-dismissible-toast.png") });
  await notice.getByText("Saved successfully").click();
  await expect(notice).toHaveCount(0);
  await save.click();
  await expect(notice).toBeVisible();
  await notice.getByRole("button", { name: "Copy token" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(text.token);
  await expect(page.getByText("Copied!", { exact: true })).toBeVisible();
  const copied = page.locator('[data-sonner-toast][data-removed="false"]').filter({ hasText: "Copied!" });
  const keyboardDismiss = copied.getByRole("button", { name: "Dismiss notification" });
  await keyboardDismiss.focus();
  await expect(keyboardDismiss).toBeFocused();
  await keyboardDismiss.press("Enter");
  await expect(copied).toHaveCount(0);
});

test("toolbar copies the verified text token and preserves the clipboard when offline", async ({ page, context, application }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const text = await createText(page, application);
  const copy = page.getByRole("button", { name: "Copy", exact: true });
  const result = page.waitForResponse(res => new URL(res.url()).pathname === "/api/new/token");
  await copy.click();
  const verified = await result;
  expect(verified.status()).toBe(204);
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(text.token);
  await page.evaluate(() => navigator.clipboard.writeText("Keep this clipboard"));
  await context.setOffline(true);
  await copy.click();
  await expect(page.getByText(/Could not verify and copy the token/)).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("Keep this clipboard");
});

test("the saved notification refuses a short code reassigned to a different document", async ({ page, context, application, redis }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const text = await createText(page, application);
  const replacement = await page.request.post(application.baseURL + "/api/new/text", { data: {
    intent: "restore", content: "Different shared text",
  } });
  expect(replacement.status()).toBe(201);
  const other = await replacement.json();
  const recordKey = "w2w:v2:share:text:" + other.id;
  const newOwner = JSON.parse(await redis.get(recordKey));
  await page.evaluate(() => navigator.clipboard.writeText("Keep the previous clipboard"));
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const copy = page.getByRole("button", { name: "Copy token", exact: true });
  await expect(copy).toBeVisible();
  await redis.multi()
    .del("w2w:v2:share:text:" + text.id, "w2w:v2:token:" + other.token)
    .set(recordKey, JSON.stringify({ ...newOwner, token: text.token }), "KEEPTTL")
    .set("w2w:v2:token:" + text.token, JSON.stringify({ kind: "text", id: other.id }), "KEEPTTL")
    .exec();
  const result = page.waitForResponse(res => new URL(res.url()).pathname === "/api/new/token");
  await copy.click();
  expect((await result).status()).toBe(410);
  await expect(page.getByText(/Could not verify and copy the token/)).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("Keep the previous clipboard");
});

test("an already-started text backup restores only its local sidebar entry after another tab deletes it", async ({ page, context, application, redis }) => {
  const text = await createText(page, application);
  await setContent(page, "Writeback content");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
  const B = await context.newPage();
  await delayFirstBackupOpen(B);
  await B.goto(application.baseURL + text.path);
  await B.waitForFunction(() => typeof window.runWriteback === "function");
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page).toHaveURL(application.baseURL + "/");
  await expect(textLink(B, text)).toHaveCount(0);
  const key = `w2w:v2:share:text:${text.id}`;
  expect(JSON.parse(await redis.get(key))).toMatchObject({ content: "Writeback content" });
  await B.evaluate(() => window.runWriteback());
  await expect(textLink(B, text)).toHaveCount(1);
  expect((await history(B)).filter(entry => entry.id === text.id)).toHaveLength(1);
  expect(JSON.parse(await redis.get(key))).toMatchObject({ content: "Writeback content" });
});

test("permanent deletion of an expired text rejects a pending backup and its sidebar writeback", async ({ page, context, application, redis }, testInfo) => {
  const text = await createText(page, application);
  const content = "Expired text in two tabs";
  await setContent(page, content);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => storedTextBackup(page, text.id)).toMatchObject({ content });

  const writer = await context.newPage();
  await delayFirstBackupOpen(writer);
  await writer.goto(application.baseURL + text.path);
  await writer.waitForFunction(() => typeof window.runWriteback === "function");
  const key = `w2w:v2:share:text:${text.id}`;
  await redis.del(key, `w2w:v2:token:${text.token}`);
  await page.reload();
  await expect(page.getByRole("button", { name: "Restore and share" })).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath("w2w-expired-text-before-delete.png") });
  await page.getByRole("button", { name: "Delete Permanently" }).click();
  await expect(page).toHaveURL(application.baseURL + "/");
  await expect(textLink(writer, text)).toHaveCount(0);

  await writer.evaluate(() => window.runWriteback());
  expect(await storedTextBackup(page, text.id)).toBeUndefined();
  expect(await history(page)).toEqual([]);
  expect(await redis.exists(key)).toBe(0);
  await page.goto(application.baseURL + text.path);
  await expect(page.getByText("No local copy in this browser.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Restore and share" })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("w2w-expired-text-after-delete.png") });
});

test("a legacy backup stays readable and an older writer cannot replace the current revision", async ({ page, application }) => {
  await page.goto(application.baseURL + "/");
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL("../../app/utils/share-backups.ts", import.meta.url))],
    bundle: true, platform: "browser", globalName: "backups", write: false,
  });
  await page.addScriptTag({ content: outputFiles[0].text });
  const result = await page.evaluate(async () => {
    const id = "ordered-test";
    const legacyWrite = async (content) => {
      const open = indexedDB.open("w2w.share-backups.v1", 1);
      open.onupgradeneeded = () => open.result.createObjectStore("copies");
      await new Promise((resolve, reject) => { open.onsuccess = resolve; open.onerror = reject; });
      const tx = open.result.transaction("copies", "readwrite");
      tx.objectStore("copies").put({ content }, `text:${id}`);
      await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = reject; });
      open.result.close();
    };
    await legacyWrite("legacy");
    const legacy = await window.backups.getBackup("text", id);
    await window.backups.saveTextBackup(id, { content: "updated" }, 2);
    await window.backups.saveTextBackup(id, { content: "updated", title: "New name", language: "python" }, 3);
    await window.backups.saveTextBackup(id, { content: "delayed" }, 1);
    await legacyWrite("delayed older client");
    return { legacy, latest: await window.backups.getBackup("text", id) };
  });
  expect(result.legacy).toEqual({ content: "legacy" });
  expect(result.latest).toEqual({ content: "updated", title: "New name", language: "python", revision: 3 });
});

test("deleting an expired local copy wins over a pending restore response", async ({ page, context, application, redis }) => {
  const text = await createText(page, application);
  const content = "Deleted while the restore response was pending";
  await setContent(page, content);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => storedTextBackup(page, text.id)).toMatchObject({ content });
  await redis.del(`w2w:v2:share:text:${text.id}`, `w2w:v2:token:${text.token}`);
  await page.reload();
  const other = await context.newPage();
  await other.goto(application.baseURL + text.path);

  let deliverResponse;
  const paused = new Promise(resolve => { deliverResponse = resolve; });
  let restored;
  await page.route("**/api/new/text", async route => {
    const response = await route.fetch();
    restored = await response.json();
    await paused;
    await route.fulfill({ response });
  });
  await page.getByRole("button", { name: "Restore and share" }).click();
  try {
    await expect.poll(() => restored?.id).toBeTruthy();
    await other.getByRole("button", { name: "Delete Permanently" }).click();
    await expect(other).toHaveURL(application.baseURL + "/");
    expect(await history(other)).toEqual([]);
    expect(await storedTextBackup(other, text.id)).toBeUndefined();
  } finally { deliverResponse(); }

  await expect(page.getByText("The new share was published. Your local copy was removed while restoring.")).toBeVisible();
  await expect(page).toHaveURL(application.baseURL + text.path);
  expect(await history(page)).toEqual([]);
  expect(await storedTextBackup(page, restored.id)).toBeUndefined();
  expect(JSON.parse(await redis.get(`w2w:v2:share:text:${restored.id}`)).content).toBe(content);
  await page.getByRole("button", { name: "Open new share" }).click();
  await expect(page).toHaveURL(application.baseURL + "/texts/" + restored.id);
});

test("restoring a snapshot leaves a later confirmed revision available for recovery", async ({ page, context, application, redis }) => {
  const text = await createText(page, application);
  await setContent(page, "Version one");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => storedTextBackup(page, text.id)).toMatchObject({ content: "Version one" });
  const writer = await context.newPage();
  await writer.goto(application.baseURL + text.path);
  await editorReady(writer);
  await setContent(writer, "Version two");
  // The save reaches Redis, but this tab has not received the confirmed revision yet.
  let releaseSave;
  const hold = new Promise(resolve => { releaseSave = resolve; });
  let paused = false;
  await writer.route("**/texts/*.data*", async route => {
    const request = route.request();
    if (request.method() !== "GET") return route.continue();
    const response = await route.fetch();
    paused = true;
    await hold;
    await route.fulfill({ response });
  });
  let releaseRestore;
  const restoring = new Promise(resolve => { releaseRestore = resolve; });
  let published;
  await page.route("**/api/new/text", async route => {
    const response = await route.fetch();
    published = await response.json();
    await restoring;
    await route.fulfill({ response });
  });
  try {
    await writer.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(() => paused).toBe(true);
    const key = `w2w:v2:share:text:${text.id}`;
    expect(JSON.parse(await redis.get(key)).content).toBe("Version two");
    await redis.del(key, `w2w:v2:token:${text.token}`);
    await page.reload();
    await page.getByRole("button", { name: "Restore and share" }).click();
    await expect.poll(() => published?.id).toBeTruthy();
    expect(JSON.parse(await redis.get(`w2w:v2:share:text:${published.id}`)).content).toBe("Version one");
    releaseSave();
    await expect.poll(() => storedTextBackup(page, text.id)).toMatchObject({ content: "Version two" });
  } finally {
    releaseSave();
    releaseRestore();
  }
  await expect(page.getByText(/A newer local copy was kept/)).toBeVisible();
  expect(await storedTextBackup(page, text.id)).toMatchObject({ content: "Version two" });
  await expect(textLink(page, text)).toHaveCount(1);
  await page.getByRole("button", { name: "Restore and share" }).click();
  await expect(page).not.toHaveURL(application.baseURL + text.path);
  await editorReady(page);
  expect(await page.evaluate(() => globalThis.monaco.editor.getEditors()[0].getValue())).toBe("Version two");
});

test("restore opens the published link even when browser history is full", async ({ page, application, redis }) => {
  const text = await createText(page, application);
  await setContent(page, "Keep my restored words");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(textLink(page, text)).toContainText("Keep my restored words");
  await expect.poll(() => storedTextBackup(page, text.id)).toMatchObject({ content: "Keep my restored words" });
  await redis.del(`w2w:v2:share:text:${text.id}`, `w2w:v2:token:${text.token}`);
  await page.reload();
  const restore = page.getByRole("button", { name: "Restore and share" });
  await expect(restore).toBeEnabled();
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "w2w.texts.v1") throw new DOMException("Storage full", "QuotaExceededError");
      return write.call(this, key, value);
    };
  });
  const publications = [];
  page.on("request", req => {
    if (req.method() === "POST" && new URL(req.url()).pathname === "/api/new/text") publications.push(req);
  });
  await restore.click();
  await expect(page).not.toHaveURL(application.baseURL + text.path);
  await editorReady(page);
  const restoredId = new URL(page.url()).pathname.split("/").pop();
  expect(JSON.parse(await redis.get(`w2w:v2:share:text:${restoredId}`)).content).toBe("Keep my restored words");
  expect(publications).toHaveLength(1);
  await expect(textLink(page, text)).toHaveCount(1);
});

test("a focused expired page can recover a late backup even without a history entry", async ({ page, context, application, redis }) => {
  const created = await page.request.post(application.baseURL + "/api/new/text", { data: {
    intent: "restore", content: "Late committed backup", title: "Late backup",
  } });
  expect(created.status()).toBe(201);
  const { id, token } = await created.json();
  const url = application.baseURL + "/texts/" + id;
  const writer = await context.newPage();
  await delayFirstBackupOpen(writer);
  await writer.addInitScript(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "w2w.texts.v1") throw new DOMException("Storage full", "QuotaExceededError");
      return write.call(this, key, value);
    };
  });
  await writer.goto(url);
  await writer.waitForFunction(() => typeof window.runWriteback === "function");
  expect(await history(writer)).toEqual([]);
  await redis.del(`w2w:v2:share:text:${id}`, `w2w:v2:token:${token}`);
  await page.goto(url);
  await page.bringToFront();
  await expect(page.getByText("No local copy in this browser.")).toBeVisible();
  const restore = page.getByRole("button", { name: "Restore and share" });
  await expect(restore).toHaveCount(0);

  await writer.evaluate(() => window.runWriteback());
  await expect(restore).toBeEnabled();
  expect(await history(page)).toEqual([]);
  await page.reload();
  await expect(restore).toBeEnabled();
  await restore.click();
  await expect(page).not.toHaveURL(url);
  await editorReady(page);
  expect(await page.evaluate(() => globalThis.monaco.editor.getEditors()[0].getValue())).toBe("Late committed backup");
});
