import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test as base, expect } from "@playwright/test";
import Redis from "ioredis";
import TrackerServer from "bittorrent-tracker/server";
import WebSocket from "ws";
import { startApplication } from "../helpers.mjs";

const test = base.extend({
  application: [async ({ browserName }, use) => {
    expect(browserName).toBe("chromium");
    const application = await startApplication();
    try { await use(application); } finally { await application.stop(); }
  }, { scope: "worker" }],
});

async function startTracker() {
  const server = new TrackerServer({ http: false, udp: false, ws: true, stats: false, interval: 1000 });
  const errors = [];
  server.on("error", (error) => errors.push(error.message));
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    url: `ws://127.0.0.1:${server.http.address().port}`,
    errors,
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** Relay real tracker signaling locally; the browser still sends file bytes over native WebRTC. */
async function localPeerContext(browser, application, tracker, { paused = false } = {}) {
  const context = await browser.newContext({ acceptDownloads: true });
  const sockets = new Set();
  const pending = [];
  const pageErrors = [];
  let released = !paused;
  const release = () => {
    released = true;
    pending.splice(0).forEach((send) => send());
  };
  context.on("page", (page) => page.on("pageerror", (error) => pageErrors.push(error.message)));
  const origin = new URL(application.baseURL).origin;
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin || ["blob:", "data:"].includes(url.protocol)) return route.continue();
    return route.abort();
  });
  // Local peers need no public STUN/TURN service. This changes only ICE server
  // configuration; connection setup, torrent hashing and data channels are real.
  await context.addInitScript(() => {
    const NativeConnection = window.RTCPeerConnection;
    const connections = [];
    window.w2wTestPeerDiagnostics = () => connections.map((connection) => ({
      state: connection.connectionState,
      ice: connection.iceConnectionState,
      localCandidates: (connection.localDescription?.sdp.match(/^a=candidate:/gm) || []).length,
      remoteCandidates: (connection.remoteDescription?.sdp.match(/^a=candidate:/gm) || []).length,
    }));
    window.RTCPeerConnection = class extends NativeConnection {
      constructor(configuration, ...rest) {
        super({ ...configuration, iceServers: [] }, ...rest);
        connections.push(this);
      }
    };
  });
  await context.routeWebSocket(/^wss?:\/\//, (route) => {
    // A peer can announce to several public trackers. Relay one shared tracker
    // only, so one server does not see duplicate sockets for the same peer ID.
    tracker.publicURL ??= route.url();
    if (route.url() !== tracker.publicURL) {
      void route.close().catch(() => {});
      return;
    }
    const socket = new WebSocket(tracker.url);
    sockets.add(socket);
    const waiting = [];
    let closed = false;
    const forward = (message) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(message);
      else if (socket.readyState === WebSocket.CONNECTING) waiting.push(message);
    };
    socket.on("open", () => waiting.splice(0).forEach((message) => socket.send(message)));
    socket.on("message", (message) => { if (!closed) route.send(message.toString()); });
    socket.on("error", () => { void route.close().catch(() => {}); });
    socket.on("close", () => { sockets.delete(socket); void route.close().catch(() => {}); });
    route.onMessage((message) => {
      if (released) forward(message);
      else pending.push(() => forward(message));
    });
    route.onClose(() => { closed = true; socket.close(); });
  });
  return {
    context, release, pageErrors,
    async stop() {
      await context.close();
      for (const socket of sockets) socket.terminate();
    },
  };
}

async function measuredSeed(sender, application, name, size, announce = "wss://tracker.test/announce") {
  const seed = await sender.context.newPage();
  await seed.goto(application.baseURL);
  await seed.route("**/test-torrent-peer.js", route => route.fulfill({
    contentType: "text/javascript",
    path: fileURLToPath(new URL("../../node_modules/webtorrent/dist/webtorrent.min.js", import.meta.url)),
  }));
  const metadata = await seed.evaluate(async ({ name, size, announce }) => {
    const { default: WebTorrent } = await import("/test-torrent-peer.js");
    const client = new WebTorrent({ uploadLimit: 512 * 1024 });
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i++) bytes[i] = i % 251;
    const file = new File([bytes], name);
    const torrent = await new Promise((resolve, reject) => {
      client.on("error", reject);
      client.seed(file, { name, pieceLength: 16 * 1024, announce: [announce] }, resolve).on("error", reject);
    });
    // Measure actual protocol messages on the other end of the data channel.
    const blocks = new Set();
    const verified = new Set();
    let requests = 0;
    let requestedBytes = 0;
    torrent.on("wire", wire => {
      wire.on("request", (piece, offset, length) => {
        requests++;
        requestedBytes += length;
        blocks.add(piece + ":" + offset);
      });
      wire.on("have", piece => verified.add(piece));
    });
    window.transferCounts = () => ({ requests, requestedBytes, distinct: blocks.size, verified: verified.size });
    return { magnet: torrent.magnetURI, filename: torrent.name, filesize: String(torrent.length) };
  }, { name, size, announce });
  const response = await seed.request.post(application.baseURL + "/api/new/token", { form: { intent: "acquireToken", ...metadata } });
  expect(response.ok()).toBe(true);
  const { share } = await response.json();
  return { share, counts: () => seed.evaluate(() => window.transferCounts()) };
}

async function receiveByToken(page, share) {
  await page.getByRole("textbox", { name: "Share token", exact: true }).fill(share.token);
  await page.getByRole("button", { name: "Receive", exact: true }).click();
}

async function verifyDownload(download, size, counts) {
  const expected = Buffer.alloc(size);
  for (let i = 0; i < size; i++) expected[i] = i % 251;
  const bytes = await readFile(await download.path());
  expect(bytes.equals(expected)).toBe(true);
  const result = await counts();
  expect(result.requestedBytes).toBe(size);
  expect(result.distinct).toBe(result.requests);
}

test("pausing a live download stops peer requests and resumes without re-fetching blocks", async ({ browser, application }) => {
  test.setTimeout(90000);
  const tracker = await startTracker();
  const sender = await localPeerContext(browser, application, tracker);
  const receiver = await localPeerContext(browser, application, tracker);
  try {
    const size = 6 * 1024 * 1024;
    const { share, counts } = await measuredSeed(sender, application, "Sample.bin", size);
    const page = await receiver.context.newPage();
    await page.goto(application.baseURL);
    await receiveByToken(page, share);
    const status = page.locator(".transfer-status-message");
    await expect(status).toContainText(/Downloading [1-9]\d%/, { timeout: 45000 });
    const before = await counts();
    expect(before.requests).toBeGreaterThan(0);
    await page.getByRole("button", { name: "Pause download", exact: true }).click();
    await expect(status).toContainText("Paused");
    // Messages already in the pipeline may arrive and verify. No new block
    // requests should reach the seed once the click has propagated.
    await page.waitForTimeout(500);
    const paused = await counts();
    expect(paused.requestedBytes).toBeLessThan(size);
    // The seed uses one block per piece. Each reply, including any still in
    // flight at pause time, must pass verification and generate a HAVE.
    await expect.poll(async () => (await counts()).verified, { timeout: 10000 }).toBe(paused.requests);
    await page.waitForTimeout(1500);
    const settled = await counts();
    expect(settled.requests).toBe(paused.requests);
    await expect(status).toContainText("Paused");
    await expect(page.locator('[data-sonner-toast][data-type="loading"]')).toHaveCount(0);
    const completed = page.waitForEvent("download", { timeout: 45000 });
    void completed.catch(() => {});
    await page.getByRole("button", { name: "Resume download", exact: true }).click();
    await expect(status).toContainText("Downloading");
    await expect(page.locator('[data-sonner-toast][data-type="loading"] [data-title]')).toHaveText(/^Downloading \d+(\.\d+)?%$/);
    await verifyDownload(await completed, size, counts);
    await expect(status).toContainText("Seeding");
    expect(receiver.pageErrors).toEqual([]);
    expect(sender.pageErrors).toEqual([]);
  } finally {
    await receiver.stop();
    await sender.stop();
    await tracker.stop();
  }
});

test("the file page pauses only its own download while another file downloads and an upload completes", async ({ browser, application }) => {
  test.setTimeout(120000);
  const tracker = await startTracker();
  const sender = await localPeerContext(browser, application, tracker);
  const receiver = await localPeerContext(browser, application, tracker);
  const third = await localPeerContext(browser, application, tracker);
  try {
    const page = await receiver.context.newPage();
    await page.goto(application.baseURL + "/new");
    await page.getByRole("button", { name: /New File/ }).click();
    const published = page.waitForResponse(r => /\/api\/[^/]+\/token$/.test(r.url()));
    const outgoing = Buffer.from("Outgoing WebRTC file\n".repeat(65536));
    await page.locator("#fileInput").setInputFiles({ name: "Outgoing.bin", mimeType: "application/octet-stream", buffer: outgoing });
    const { share: upload } = await (await published).json();
    await expect(page).toHaveURL(/\/files\/[^/]+\/?$/);
    await expect(page.locator(".transfer-status-message")).toContainText("Seeding");
    await page.getByRole("link", { name: "Home", exact: true }).click();
    await expect.poll(() => tracker.publicURL).toBeTruthy();

    const firstSize = 8 * 1024 * 1024;
    const secondSize = 5 * 1024 * 1024;
    const first = await measuredSeed(sender, application, "First.bin", firstSize, tracker.publicURL);
    const second = await measuredSeed(sender, application, "Second.bin", secondSize, tracker.publicURL);
    const downloads = new Map();
    page.on("download", file => downloads.set(file.suggestedFilename(), file));
    await receiveByToken(page, first.share);
    await expect.poll(async () => (await first.counts()).verified, { timeout: 45000 }).toBeGreaterThan(0);
    await receiveByToken(page, second.share);
    await expect.poll(async () => (await second.counts()).verified, { timeout: 45000 }).toBeGreaterThan(0);
    const select = async share => {
      await page.locator('#sidebar-navigation a[href="/files/' + share.id + '"]').click();
      await expect(page).toHaveURL(application.baseURL + "/files/" + share.id);
    };
    await expect(page.locator(".transfer-download-toggle")).toBeDisabled();
    await select(first.share);
    await page.getByRole("button", { name: "Pause download", exact: true }).click();
    await expect(page.locator(".transfer-status-message")).toContainText("Paused");
    await page.waitForTimeout(500);
    const paused = await first.counts();
    const other = await second.counts();
    await select(second.share);
    await expect(page.getByRole("button", { name: "Pause download", exact: true })).toBeEnabled();

    // A third peer requests a file from the very tab with the paused receive.
    const peer = await third.context.newPage();
    await peer.goto(application.baseURL);
    const uploaded = peer.waitForEvent("download", { timeout: 45000 });
    void uploaded.catch(() => {});
    await receiveByToken(peer, upload);
    expect((await readFile(await (await uploaded).path())).equals(outgoing)).toBe(true);
    await expect.poll(() => downloads.has("Second.bin"), { timeout: 45000 }).toBe(true);
    await verifyDownload(downloads.get("Second.bin"), secondSize, second.counts);
    expect((await second.counts()).requests).toBeGreaterThan(other.requests);
    expect((await first.counts()).requests).toBe(paused.requests);
    expect(downloads.has("First.bin")).toBe(false);
    // The completed file's page must not silently retarget its button.
    await expect(page.locator(".transfer-download-toggle")).toBeDisabled();
    await select(first.share);
    await page.getByRole("button", { name: "Resume download", exact: true }).click();
    await expect.poll(() => downloads.has("First.bin"), { timeout: 45000 }).toBe(true);
    await verifyDownload(downloads.get("First.bin"), firstSize, first.counts);
    await expect(page.locator(".transfer-status-message")).toContainText("Seeding · 3 files");
    expect([...receiver.pageErrors, ...sender.pageErrors, ...third.pageErrors]).toEqual([]);
  } finally {
    await third.stop();
    await receiver.stop();
    await sender.stop();
    await tracker.stop();
  }
});

async function expectReloadConfirmation(page) {
  // Chromium requires a real user gesture before displaying beforeunload.
  await page.locator('.transfer-status-label [role="status"]').click();
  const previousURL = page.url();
  const dialogPromise = page.waitForEvent("dialog", { timeout: 10000 });
  const reload = page.reload({ timeout: 10000 }).catch(() => null);
  const dialog = await dialogPromise;
  expect(dialog.type()).toBe("beforeunload");
  await dialog.dismiss();
  await reload;
  expect(page.url()).toBe(previousURL);
  await expect(page.locator(".transfer-status-label")).toBeVisible();
}

test("a file can be selected again after publishing its token fails", async ({ browser, application }) => {
  const tracker = await startTracker();
  const sender = await localPeerContext(browser, application, tracker);
  try {
    const page = await sender.context.newPage();
    await page.goto(application.baseURL + "/new");
    await page.getByRole("button", { name: /New File/ }).click();
    let attempts = 0;
    await page.route(/\/api\/[^/]+\/token$/, (route) => {
      attempts += 1;
      if (attempts === 1) {
        return route.fulfill({ status: 503, json: { error: "Try publishing again" } });
      }
      return route.continue();
    });
    const picker = page.locator("#fileInput");
    const file = {
      name: "w2w-retry.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Same-file retry"),
    };
    await picker.setInputFiles(file);
    await expect(page.getByText("Try publishing again")).toBeVisible();
    await expect(picker).toHaveValue("");
    await picker.setInputFiles(file);
    await expect(page).toHaveURL(/\/files\/[a-f0-9]{40}\/?(?:\?.*)?$/);
    expect(attempts).toBe(2);
    expect(sender.pageErrors).toEqual([]);
  } finally {
    await sender.stop();
    await tracker.stop();
  }
});

for (const known of [false, true]) {
  test(`reseeding refuses different bytes without changing either browser record (known=${known})`, async ({ browser, application }) => {
    const tracker = await startTracker();
    const sender = await localPeerContext(browser, application, tracker);
    const original = { name: "signed.pdf", mimeType: "application/pdf", buffer: Buffer.from("signed A") };
    const different = { ...original, buffer: Buffer.from("signed B") };
    async function publish(file) {
      const tab = await sender.context.newPage();
      await tab.goto(application.baseURL + "/new");
      await tab.getByRole("button", { name: /New File/ }).click();
      await tab.locator("#fileInput").setInputFiles(file);
      await expect(tab).toHaveURL(/\/files\/[a-f0-9]{40}\/?(?:\?.*)?$/);
      return tab;
    }
    try {
      if (known) await publish(different);
      const page = await publish(original);
      const id = new URL(page.url()).pathname.split("/")[2];
      await page.getByRole("button", { name: "Add to favorites" }).click();
      await page.getByRole("button", { name: "Seed", exact: true }).click();
      await page.getByLabel("Filename").fill("Contract");
      await page.locator("[name=notes]").fill("Signed");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await page.getByRole("button", { name: "Seed", exact: true }).click();
      const history = () => page.evaluate(() => JSON.parse(localStorage.getItem("w2w.files.v1")).map(
        ({ id, shareId, displayName, notes, favorite }) => ({ id, shareId, displayName, notes, favorite }),
      ));
      const initial = await history();
      const publication = [];
      page.on("request", (request) => {
        if (request.method() === "POST" && /\/api\/[^/]+\/token$/.test(new URL(request.url()).pathname)) publication.push(request.url());
      });
      await page.getByLabel("Filename").fill("Unsaved rename");
      await page.locator("#fileInput").setInputFiles(different);
      await expect(page.getByText("Please select the originally shared file.")).toBeVisible();
      expect(publication).toHaveLength(0);
      expect(await history()).toEqual(initial);
      await page.locator("#fileInput").setInputFiles(original);
      await expect(page.getByRole("button", { name: "Seed", exact: true })).toBeVisible();
      expect(new URL(page.url()).pathname.split("/")[2]).toBe(id);
      expect(publication).toHaveLength(1);
      expect(sender.pageErrors).toEqual([]);
    } finally {
      await sender.stop();
      await tracker.stop();
    }
  });
}

async function localFileCopy(page, id) {
  return page.evaluate(async id => new Promise((resolve, reject) => {
    const open = indexedDB.open("w2w.share-backups.v1");
    open.onupgradeneeded = () => open.result.createObjectStore("copies");
    open.onsuccess = () => {
      const r = open.result.transaction("copies").objectStore("copies").get(`file:${id}`);
      r.onsuccess = async () => {
        open.result.close();
        try { resolve(r.result ? await r.result.entries[0].blob.text() : null); }
        catch (e) { reject(e); }
      };
      r.onerror = () => reject(r.error);
    };
    open.onerror = () => reject(open.error);
  }), id);
}

async function rememberTestText(page, baseURL) {
  const created = await page.request.post(baseURL + "/api/new/text", {
    data: { intent: "restore", content: "A saved text for editing" },
  });
  expect(created.status()).toBe(201);
  const path = "/texts/" + (await created.json()).id;
  await page.goto(baseURL + path);
  await expect(page.locator(`#sidebar nav a[href="${path}"]`)).toBeVisible();
  return path;
}

test("filename and notes edited during a pending backup survive completion", async ({ browser, application }) => {
  const tracker = await startTracker();
  const sender = await localPeerContext(browser, application, tracker);
  try {
    const page = await sender.context.newPage();
    await page.goto(application.baseURL + "/new");
    await page.getByRole("button", { name: /New File/ }).click();
    await page.evaluate(() => {
      const open = indexedDB.open.bind(indexedDB);
      IDBFactory.prototype.open = (...args) => {
        const request = open(...args);
        if (args[0] !== "w2w.share-backups.v1") return request;
        IDBFactory.prototype.open = open;
        return new Proxy(request, {
          get(target, key) { return Reflect.get(target, key, target); },
          set(target, key, value) {
            if (key === "onsuccess") target.onsuccess = () => { window.completeBackup = () => value.call(target); };
            else target[key] = value;
            return true;
          },
        });
      };
    });
    await page.locator("#fileInput").setInputFiles({ name: "pending.txt", mimeType: "text/plain", buffer: Buffer.from("pending") });
    await page.waitForFunction(() => !!window.completeBackup);
    await page.getByLabel("Filename").fill("Later name");
    await page.locator("[name=notes]").fill("Later notes");
    await page.evaluate(() => window.completeBackup());
    await expect(page.getByText(/File seeded!/)).toBeVisible();
    await expect(page.getByLabel("Filename")).toHaveValue("Later name");
    await expect(page.locator("[name=notes]")).toHaveValue("Later notes");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page).toHaveURL(/\/files\/[a-f0-9]{40}/);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("w2w.files.v1"))[0])).toMatchObject({
      displayName: "Later name", notes: "Later notes",
    });
  } finally { await sender.stop(); await tracker.stop(); }
});

test("online refresh checks an already cached file without renewing it or deleting its history", async ({ page, application }) => {
  const redis = new Redis(application.redis);
  try {
    const id = "7".repeat(40);
    const key = "w2w:v2:share:file:" + id;
    const share = await (await page.request.post(application.baseURL + "/api/new/token", {
      form: { intent: "acquireToken", magnet: "magnet:?xt=urn:btih:" + id, filename: "expiry.txt", filesize: "4" },
    })).json();
    expect(share.share.id).toBe(id);
    await page.goto(application.baseURL + "/files/" + id);
    await expect(page.getByRole("heading", { name: "expiry.txt" })).toBeVisible();
    const passive = () => page.waitForResponse(response => response.url().includes("/api/files?ids=" + id));
    await redis.pexpire(key, 15_000);
    const first = passive();
    await page.goto(application.baseURL + "/");
    expect((await first).ok()).toBe(true);
    expect(await redis.pttl(key)).toBeLessThanOrEqual(15_000);
    expect(await redis.del(key)).toBe(1);
    const next = passive();
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    expect((await next).ok()).toBe(true);
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("w2w.files.v1"))[0]?.status)).toBe("expired");
    expect(await redis.exists(key)).toBe(0);
  } finally { await redis.quit(); }
});

test("saving file notes finishes without replacing a pending navigation to a text", async ({ page, application }) => {
  const textPath = await rememberTestText(page, application.baseURL);
  await page.goto(application.baseURL + "/new");
  await page.getByRole("button", { name: /New File/ }).click();
  const notes = "Keep these edits while I open the text.";
  await page.getByRole("textbox", { name: "Notes" }).fill(notes);
  await page.evaluate(() => new Promise(locked => {
    void navigator.locks.request("w2w.files.v1", () => new Promise(release => {
      window.releaseFileSave = release;
      locked();
    }));
  }));
  await page.getByRole("button", { name: "Save", exact: true }).click();
  let textLoader;
  await page.route(application.baseURL + textPath + ".data*", route => { textLoader = route; }, { times: 1 });
  await page.locator(`#sidebar nav a[href="${textPath}"]`).click();
  await expect.poll(() => !!textLoader).toBe(true);
  await page.evaluate(() => window.releaseFileSave());
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("w2w.files.v1"))[0]?.notes)).toBe(notes);
  await textLoader.continue();
  await expect(page).toHaveURL(application.baseURL + textPath);
  await expect(page.getByRole("textbox", { name: "Text filename" })).toBeVisible();
});

test("Undo from Home restores the file without taking over a text edited in the meantime", async ({ browser, application }) => {
  test.setTimeout(90000);
  const tracker = await startTracker();
  const sender = await localPeerContext(browser, application, tracker);
  try {
    const page = await sender.context.newPage();
    const textPath = await rememberTestText(page, application.baseURL);
    await page.goto(application.baseURL + "/new");
    await page.getByRole("button", { name: /New File/ }).click();
    await page.locator("#fileInput").setInputFiles({ name: "undo.txt", mimeType: "text/plain", buffer: Buffer.from("my copy") });
    await expect(page.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
    const filePath = new URL(page.url()).pathname.replace(/\/$/, "");
    const id = filePath.split("/")[2];
    const remove = async () => {
      await page.getByRole("button", { name: "Delete", exact: true }).click();
      await page.getByRole("button", { name: "Yes, delete it!" }).click();
      await expect(page).toHaveURL(application.baseURL + "/");
    };
    const undo = page.getByRole("button", { name: "Undo", exact: true });
    await remove();
    await undo.click();
    await expect(page).toHaveURL(application.baseURL + filePath);
    expect(await localFileCopy(page, id)).toBe("my copy");
    await expect(undo).toHaveCount(0);
    await remove();
    await page.evaluate(() => {
      // Hold Undo's database open until the user has started editing elsewhere.
      const open = IDBFactory.prototype.open;
      IDBFactory.prototype.open = function (...args) {
        const request = open.apply(this, args);
        if (args[0] === "w2w.share-backups.v1") {
          IDBFactory.prototype.open = open;
          request.addEventListener("success", event => {
            event.stopImmediatePropagation();
            window.finishFileUndo = () => request.dispatchEvent(new Event("success"));
          }, { once: true });
        }
        return request;
      };
    });
    await undo.click();
    await page.waitForFunction(() => typeof window.finishFileUndo === "function");
    await page.locator(`#sidebar nav a[href="${textPath}"]`).click();
    await page.waitForFunction(() => globalThis.monaco?.editor?.getEditors().length === 1);
    const unsaved = "Unpublished edits must stay in my editor";
    await page.evaluate(value => globalThis.monaco.editor.getEditors()[0].setValue(value), unsaved);
    await page.evaluate(() => window.finishFileUndo());
    await expect(page.locator(`#sidebar nav a[href="${filePath}"]`)).toBeVisible();
    expect(await localFileCopy(page, id)).toBe("my copy");
    await expect(page).toHaveURL(application.baseURL + textPath);
    expect(await page.evaluate(() => globalThis.monaco.editor.getEditors()[0].getValue())).toBe(unsaved);
  } finally {
    await sender.stop();
    await tracker.stop();
  }
});

for (const fullHistory of [false, true]) test(`an expired sent file can be restored and removed (history full: ${fullHistory})`, async ({ browser, application }, testInfo) => {
  const tracker = await startTracker();
  const sender = await localPeerContext(browser, application, tracker);
  const redis = new Redis({ host: application.redis.host, port: application.redis.port });
  try {
    let page = await sender.context.newPage();
    const contents = "Content for browser-only recovery";
    await page.goto(application.baseURL + "/new");
    await page.getByRole("button", { name: /New File/ }).click();
    await page.locator("#fileInput").setInputFiles({ name: "local-copy.txt", mimeType: "text/plain", buffer: Buffer.from(contents) });
    await expect(page).toHaveURL(/\/files\/[a-f0-9]{40}/);
    const id = new URL(page.url()).pathname.split("/")[2];
    await expect.poll(() => localFileCopy(page, id)).toBe(contents);
    const key = `w2w:v2:share:file:${id}`;
    expect(await redis.del(key)).toBe(1);
    await page.close();
    page = await sender.context.newPage();
    if (fullHistory) await page.addInitScript(() => {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        if (key === "w2w.files.v1") throw new DOMException("Quota exceeded", "QuotaExceededError");
        return original.call(this, key, value);
      };
    });
    await page.goto(application.baseURL + "/files/" + id);
    await expect(page.getByRole("heading", { name: "Content Expired" })).toBeVisible();
    if (fullHistory) expect(await page.evaluate(() => JSON.parse(localStorage.getItem("w2w.files.v1"))[0].status)).toBeUndefined();
    const restore = page.getByRole("button", { name: "Restore and share" });
    await expect(restore).toBeEnabled();
    await page.screenshot({ path: testInfo.outputPath("w2w-expired-file-recovery.png") });
    if (fullHistory) {
      let release;
      const paused = new Promise(resolve => { release = resolve; });
      let published = false;
      await page.route("**/api/files", async route => {
        if (!route.request().postData()?.includes("intent=publish")) return route.continue();
        const response = await route.fetch();
        published = response.ok();
        await paused;
        await route.fulfill({ response });
      });
      const token = page.locator('input[name="token"]');
      try {
        await restore.click();
        await expect.poll(() => published).toBe(true);
        await page.locator("#sidebar > a").click();
        await token.fill("42");
      } finally { release(); }
      const open = page.getByRole("button", { name: "Open new share" });
      await expect(open).toBeVisible();
      await expect(page).toHaveURL(application.baseURL + "/");
      await expect(token).toHaveValue("42");
      await open.click();
    } else {
      await restore.click();
    }
    await expect(page.getByRole("button", { name: "Seed" })).toBeVisible();
    await expect(page.locator(".file-title-copy[role=button]")).toBeVisible();
    expect(await redis.exists(key)).toBe(1);
    expect(await localFileCopy(page, id)).toBe(contents);
    expect(await redis.del(key)).toBe(1);
    const expired = await sender.context.newPage();
    await expired.goto(application.baseURL + "/files/" + id);
    await expect(expired.getByRole("button", { name: "Restore and share" })).toBeEnabled();
    await expired.getByRole("button", { name: "Delete Permanently" }).click();
    await expect(expired).toHaveURL(application.baseURL + "/");
    expect(await localFileCopy(expired, id)).toBeNull();
  } finally {
    await redis.quit();
    await sender.stop();
    await tracker.stop();
  }
});

test("the original download spinner stays until dismissed and leaves bottom progress visible", async ({ browser, application }) => {
  const tracker = await startTracker();
  const receiver = await localPeerContext(browser, application, tracker, { paused: true });
  try {
    const page = await receiver.context.newPage();
    await page.goto(application.baseURL + "/", { waitUntil: "networkidle" });
    const notice = page.locator("[data-sonner-toast]").filter({ hasText: /Downloading/ });
    const status = page.locator(".transfer-status");
    for (const [index, key] of ["Enter", "Space", null].entries()) {
      if (!key) await page.setViewportSize({ width: 390, height: 844 });
      const id = (index + 1).toString().repeat(40);
      const response = await page.request.post(application.baseURL + "/api/new/token", {
        form: { intent: "acquireToken", magnet: "magnet:?xt=urn:btih:" + id, filename: "example.txt", filesize: "12" },
      });
      expect(response.ok()).toBe(true);
      const { token } = await response.json();
      await page.getByRole("textbox", { name: "Share token", exact: true }).fill(token);
      await page.getByRole("button", { name: "Receive", exact: true }).click();
      await expect(notice).toHaveCSS("opacity", "1");
      await expect(notice).toHaveAttribute("data-y-position", "top");
      await expect(notice).toHaveAttribute("data-type", "loading");
      await expect(notice.locator("[data-title]")).toHaveText("Downloading");
      await expect(notice.locator("[data-close-button]")).toHaveCount(0);
      await expect(status).toContainText("Downloading");
      if (key) {
        await notice.focus();
        await notice.press(key);
        await expect(notice).toHaveCount(0, { timeout: 2000 });
      } else {
        const home = page.locator("#mobile-home");
        await home.click({ trial: true });
        const bounds = await home.boundingBox();
        expect((await notice.boundingBox()).y).toBeGreaterThanOrEqual(bounds.y + bounds.height);
        // Metadata is unavailable while signaling is paused. No made-up 0% or timed hint.
        await page.waitForTimeout(4500);
        await expect(notice.locator("[data-title]")).toHaveText("Downloading");
        await notice.locator("[data-title]").click();
        await expect(notice).toHaveCount(0);
      }
      await expect(status).toContainText("Downloading");
    }
    expect(receiver.pageErrors).toEqual([]);
  } finally {
    await receiver.stop();
    await tracker.stop();
  }
});

test("an encoded magnet with a tracker restarts a stalled receive after its progress toast was dismissed", async ({ browser, application }, testInfo) => {
  test.setTimeout(100000);
  const tracker = await startTracker();
  const sender = await localPeerContext(browser, application, tracker);
  const receiver = await localPeerContext(browser, application, tracker);
  try {
    const seed = await sender.context.newPage();
    const page = await receiver.context.newPage();
    await seed.goto(application.baseURL + "/new");
    await seed.getByRole("button", { name: /New File/ }).click();
    const bytes = Buffer.from("WebRTC transfer integrity\n".repeat(8192));
    const published = seed.waitForResponse(r => /\/api\/[^/]+\/token$/.test(r.url()));
    await seed.locator("#fileInput").setInputFiles({ name: "tracker.txt", mimeType: "text/plain", buffer: bytes });
    const { share } = await (await published).json();
    const params = new URL(share.magnet).searchParams;
    const paste = value => page.evaluate(value => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", value);
      document.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    }, value);
    // Wait for the document paste listener to be installed after hydration.
    await page.goto(application.baseURL + "/", { waitUntil: "networkidle" });
    await paste("magnet:?xt=urn:btih:" + share.id);
    // Capture settled UI on both sides of Sonner's entrance and exit animations.
    const progress = page.locator("[data-sonner-toast]").filter({ hasText: /Downloading/ });
    await expect(progress).toHaveCSS("opacity", "1");
    await page.screenshot({ path: testInfo.outputPath("w2w-progress-before-dismiss.png"), animations: "disabled" });
    await progress.locator("[data-title]").click();
    await expect(progress).toHaveCount(0);
    await expect(page.locator(".transfer-status")).toContainText("Downloading");
    await page.screenshot({ path: testInfo.outputPath("w2w-progress-after-dismiss.png"), animations: "disabled" });
    const download = page.waitForEvent("download", { timeout: 60000 });
    await paste("magnet:?" + params.toString());
    expect((await readFile(await (await download).path())).equals(bytes)).toBe(true);
    await expect(progress).toHaveCount(0);
    await expect.poll(async () => (await localFileCopy(page, share.id)) === bytes.toString()).toBe(true);
    expect(receiver.pageErrors).toEqual([]);
  } finally {
    await receiver.stop();
    await sender.stop();
    await tracker.stop();
  }
});

test("a variable-length token starts a real download and transfers survive page navigation", async ({ browser, application }, testInfo) => {
  test.setTimeout(120000);
  const tracker = await startTracker();
  const sender = await localPeerContext(browser, application, tracker);
  const receiver = await localPeerContext(browser, application, tracker, { paused: true });
  let releaseLookup;
  try {
    const seedPage = await sender.context.newPage();
    await seedPage.goto(application.baseURL + "/new");
    await seedPage.getByRole("button", { name: /New File/ }).click();
    await expect(seedPage.locator("#fileInput")).toBeAttached();
    await expect(seedPage.getByRole("textbox", { name: "Token", exact: true })).toHaveValue("");

    const bytes = Buffer.alloc(512 * 1024);
    for (let index = 0; index < bytes.length; index++) bytes[index] = index % 251;
    const published = seedPage.waitForResponse((response) =>
      /\/api\/[^/]+\/token/.test(new URL(response.url()).pathname)
      && response.request().method() === "POST"
      && response.request().postData()?.includes("acquireToken"));
    await seedPage.locator("#fileInput").setInputFiles({
      name: "w2w-browser-transfer.bin", mimeType: "application/octet-stream", buffer: bytes,
    });
    const response = await published;
    expect(response.status()).toBe(200);
    const share = await response.json();
    expect(share.token).toMatch(/^\d{1,6}$/);
    await expect(seedPage.locator(".transfer-status")).toContainText("Seeding");
    await expect(seedPage).toHaveURL(/\/files\/[^/]+\/?(?:\?.*)?$/);
    await seedPage.getByRole("link", { name: "Home", exact: true }).click();
    await expect(seedPage.locator(".transfer-status")).toContainText("Seeding");

    const receivePage = await receiver.context.newPage();
    const requests = [];
    receivePage.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/new/token" && request.method() === "POST") {
        requests.push(request.postData());
      }
    });
    await receivePage.goto(application.baseURL + "/");
    const lookupGate = new Promise((resolve) => { releaseLookup = resolve; });
    let markLookupReady;
    const lookupReady = new Promise((resolve) => { markLookupReady = resolve; });
    await receivePage.route("**/api/new/token", async (route) => {
      const response = await route.fetch();
      markLookupReady();
      await lookupGate;
      await route.fulfill({ response });
    });
    const input = receivePage.getByRole("textbox", { name: "Share token", exact: true });
    await input.fill("12345");
    // Typed tokens shorter than six digits wait for Enter, even if this prefix
    // already identifies a valid share. Six-digit typing still uses 600 ms.
    await receivePage.waitForTimeout(900);
    expect(requests).toEqual([]);
    const downloadPromise = receivePage.waitForEvent("download", { timeout: 60000 });
    // A prior assertion can close the context before this promise is awaited.
    // Handle rejection immediately so teardown cannot hide the original error.
    void downloadPromise.catch(() => {});
    await input.fill(share.token);
    if (share.token.length < 6) await input.press("Enter");
    await expect.poll(() => requests.length).toBe(1);
    await lookupReady;
    // An accepted download intent survives navigation even while its real
    // server response is still in flight.
    await receivePage.getByRole("button", { name: "New", exact: true }).click();
    await expect(receivePage).toHaveURL(/\/new$/);
    releaseLookup();
    await expect(receivePage.locator(".transfer-status")).toContainText("Downloading");
    for (const [name, page] of [["seeding-status-desktop", seedPage], ["downloading-status-desktop", receivePage]]) {
      const path = testInfo.outputPath(`${name}.png`);
      await page.screenshot({ path, animations: "disabled" });
      await testInfo.attach(name, { path, contentType: "image/png" });
    }
    const desktopViewport = seedPage.viewportSize();
    await seedPage.setViewportSize({ width: 390, height: 844 });
    // The wrapper has no width: its visible children are fixed to the viewport.
    await expect(seedPage.locator(".transfer-status-label")).toBeVisible();
    const mobileScreenshot = testInfo.outputPath("seeding-status-mobile.png");
    await seedPage.screenshot({ path: mobileScreenshot, animations: "disabled" });
    await testInfo.attach("seeding-status-mobile", {
      path: mobileScreenshot, contentType: "image/png",
    });
    if (desktopViewport) await seedPage.setViewportSize(desktopViewport);
    receiver.release();

    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe("w2w-browser-transfer.bin");
    expect(await download.failure()).toBeNull();
    expect(await readFile(await download.path())).toEqual(bytes);
    await expect(receivePage.locator(".transfer-status")).toContainText("Seeding");
    await expect.poll(() => receivePage.evaluate(async id => {
      return await new Promise(resolve => {
        const open = indexedDB.open("w2w.share-backups.v1");
        open.onupgradeneeded = () => open.result.createObjectStore("copies");
        open.onsuccess = () => {
          const r = open.result.transaction("copies").objectStore("copies").get(`file:${id}`);
          r.onsuccess = () => { open.result.close(); resolve(r.result?.entries[0].blob.size); };
        };
      });
    }, share.share.id)).toBe(bytes.length);
    expect(requests).toHaveLength(1);
    // Finished downloads also seed; closing either participant interrupts work.
    await expectReloadConfirmation(seedPage);
    await expectReloadConfirmation(receivePage);
    expect(sender.pageErrors).toEqual([]);
    expect(receiver.pageErrors).toEqual([]);
    expect(tracker.errors).toEqual([]);
    const evidencePath = testInfo.outputPath("real-webrtc-transfer.json");
    await writeFile(evidencePath, JSON.stringify({ bytes: bytes.length, peers: 2, signaling: "local WebSocket tracker", transport: "native WebRTC data channel", contentMatches: true }));
    await testInfo.attach("real-webrtc-transfer", { path: evidencePath, contentType: "application/json" });
  } finally {
    releaseLookup?.();
    const peers = await Promise.all([sender, receiver].map(async (peer) => ({
      errors: peer.pageErrors,
      pages: await Promise.all(peer.context.pages().map((page) =>
        page.evaluate(() => window.w2wTestPeerDiagnostics?.()).catch(() => null))),
    })));
    const diagnosticsPath = testInfo.outputPath("peer-diagnostics.json");
    await writeFile(diagnosticsPath, JSON.stringify({ peers, trackerErrors: tracker.errors }));
    await testInfo.attach("peer-diagnostics", { path: diagnosticsPath, contentType: "application/json" });
    await receiver.stop();
    await sender.stop();
    await tracker.stop();
  }
});

test("editing a token discards an earlier successful lookup", async ({ page, application }) => {
  const publication = await fetch(application.baseURL + "/api/new/token", {
    method: "POST",
    body: new URLSearchParams({
      intent: "acquireToken", filename: "stale-lookup.txt", filesize: "21",
      magnet: "magnet:?xt=urn:btih:8a06bb813af346d8732e6b50fb46b2f687163784&dn=stale-lookup.txt",
    }),
  });
  expect(publication.status).toBe(200);
  const { token } = await publication.json();
  let release;
  let markReady;
  let markReleased;
  const gate = new Promise((resolve) => { release = resolve; });
  const ready = new Promise((resolve) => { markReady = resolve; });
  const released = new Promise((resolve) => { markReleased = resolve; });
  await page.route("**/api/new/token", async (route) => {
    const response = await route.fetch();
    markReady();
    await gate;
    // Clearing the field aborts the browser request; a late response may
    // already have arrived at the server and must still be ignored locally.
    try { await route.fulfill({ response }); } catch { /* Browser cancelled it. */ }
    finally { markReleased(); }
  });
  try {
    await page.goto(application.baseURL + "/");
    const input = page.getByRole("textbox", { name: "Share token", exact: true });
    await input.fill(token);
    if (token.length < 6) await input.press("Enter");
    await ready;
    await input.fill("");
    release();
    await released;
    await page.waitForTimeout(700);
    await expect(page.locator(".transfer-status")).toHaveCount(0);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("w2w.files.v1") || "[]"))).toEqual([]);
    await expect(page.locator("#token-input-hint")).toHaveCount(0);
  } finally { release(); }
});

test("short typing waits for Enter, pasting starts immediately, and six digits start automatically", async ({ page, context, application }) => {
  const requests = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/new/token" && request.method() === "POST") requests.push(request.postData());
  });
  // Find unused aliases without assuming which short tokens other tests own.
  const findMissingToken = async (length) => {
    for (let candidate = 0; candidate < 10; candidate++) {
      const token = String(candidate).padStart(length, "0");
      const response = await fetch(application.baseURL + "/api/new/token", {
        method: "POST", body: new URLSearchParams({ intent: "acquireMagnet", token }),
      });
      expect(response.ok).toBe(true);
      if (!(await response.json()).type) return token;
    }
    throw new Error(`No unused ${length}-digit token available`);
  };
  const shortToken = await findMissingToken(1);
  const sixDigitToken = await findMissingToken(6);
  await page.goto(application.baseURL + "/");
  // Pause at a known future instant: the Node and browser clocks can differ by
  // a few milliseconds, so pauseAt(new Date()) can accidentally move backwards.
  await page.clock.install({ time: new Date("2025-01-01T00:00:00Z") });
  await page.clock.pauseAt(new Date("2025-01-01T01:00:00Z"));
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: application.baseURL });
  const input = page.getByRole("textbox", { name: "Share token", exact: true });
  for (const typed of ["1", "12", "123", "1234", "12345"]) {
    await input.fill(typed);
    await page.clock.runFor(700);
    expect(requests).toHaveLength(0);
  }
  await input.fill(shortToken);
  await input.press("Enter");
  await expect.poll(() => requests.length).toBe(1);
  await expect(page.locator("#token-input-hint")).toContainText("No share found");
  await input.press("Enter");
  await expect.poll(() => requests.length).toBe(2);
  await expect(page.locator("#token-input-hint")).toContainText("No share found");

  await input.fill("");
  await page.evaluate((token) => navigator.clipboard.writeText(token), shortToken);
  await input.click();
  await input.press("ControlOrMeta+V");
  // The page clock remains paused: paste must issue its request immediately,
  // without waiting for the typing debounce to advance.
  await expect.poll(() => requests.length).toBe(3);
  await expect(page.locator("#token-input-hint")).toContainText("No share found");

  await input.fill(sixDigitToken);
  await page.clock.runFor(599);
  expect(requests).toHaveLength(3);
  await page.clock.runFor(1);
  await expect.poll(() => requests.length).toBe(4);
  await expect(page.locator("#token-input-hint")).toContainText("No share found");
  await expect(page.locator(".transfer-status")).toHaveCount(0);
});

test("token guidance appears on hover without moving the input and closes with Escape", async ({ page, application }, testInfo) => {
  await page.goto(application.baseURL + "/");
  const input = page.getByRole("textbox", { name: "Share token", exact: true });
  const tooltip = page.getByRole("tooltip");
  const guidance = "Paste a token, or enter it and select Receive.";
  await expect(input).toBeVisible();
  expect(await input.getAttribute("title")).toBeNull();
  await expect(page.getByText("Receive using your token:", { exact: true })).toHaveCount(0);
  await expect(page.locator("#token-input-hint")).toHaveCount(0);
  await expect(tooltip).toHaveCount(0);
  const originalBox = await input.boundingBox();
  expect(originalBox).not.toBeNull();
  await input.hover();
  await expect(tooltip).toHaveText(guidance);
  await expect(tooltip).toBeVisible();
  expect(await input.boundingBox()).toEqual(originalBox);
  const screenshot = testInfo.outputPath("token-tooltip-desktop.png");
  await page.screenshot({ path: screenshot, animations: "disabled" });
  await testInfo.attach("token-tooltip-desktop", { path: screenshot, contentType: "image/png" });
  await page.keyboard.press("Escape");
  await expect(tooltip).toHaveCount(0);
  expect(await input.boundingBox()).toEqual(originalBox);

  await page.mouse.move(0, 0);
  await input.focus();
  await expect(tooltip).toHaveText(guidance);
  await page.keyboard.press("Escape");
  await expect(tooltip).toHaveCount(0);
  await expect(input).toHaveValue("");
});

test("an idle browser reloads without an interruption prompt", async ({ page, application }) => {
  const dialogs = [];
  page.on("dialog", async (dialog) => { dialogs.push(dialog.type()); await dialog.dismiss(); });
  await page.route("**/*", (route) => new URL(route.request().url()).origin === new URL(application.baseURL).origin
    ? route.continue() : route.abort());
  await page.goto(application.baseURL + "/");
  await page.getByRole("textbox", { name: "Share token", exact: true }).click();
  await expect(page.locator(".transfer-status")).toHaveCount(0);
  await page.reload();
  await expect(page.locator("#sidebar")).toBeVisible();
  expect(dialogs).toEqual([]);
});

test("removing one received share revokes only its links and a new receive restores its backup", async ({ browser, application }) => {
  test.setTimeout(120000);
  const tracker = await startTracker();
  const sender = await localPeerContext(browser, application, tracker);
  const receiver = await localPeerContext(browser, application, tracker);
  const redis = new Redis(application.redis);
  try {
    const seed = await sender.context.newPage();
    const page = await receiver.context.newPage();
    await seed.goto(application.baseURL + "/");
    await page.goto(application.baseURL + "/");
    const input = page.getByRole("textbox", { name: "Share token" });
    const shares = [];
    for (const name of ["first.txt", "second.txt"]) {
      await seed.getByRole("button", { name: "New", exact: true }).click();
      await seed.getByRole("button", { name: /New File/ }).click();
      const published = seed.waitForResponse(response => /\/api\/[^/]+\/token$/.test(response.url()));
      await seed.locator("#fileInput").setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from(name) });
      const { share } = await (await published).json();
      await expect(seed.getByRole("button", { name: "Seed", exact: true })).toBeVisible();
      if (shares.length === 1) {
        await page.evaluate(id => {
          const write = IDBObjectStore.prototype.put;
          IDBObjectStore.prototype.put = function (value, key) {
            if (key === "file:" + id && !window.allowBackupRetry) throw new DOMException("Test quota limit", "QuotaExceededError");
            return write.call(this, value, key);
          };
        }, share.id);
      }
      await input.fill(share.token);
      await input.press("Enter");
      const link = page.locator("#fileList a", { hasText: name });
      await expect(link).toBeVisible({ timeout: 45000 });
      if (shares.length === 1) {
        await expect(page.getByText(/browser could not save a backup/)).toBeVisible();
        expect(await localFileCopy(page, share.id)).toBeNull();
        await page.evaluate(() => { window.allowBackupRetry = true; });
        await input.press("Enter");
      }
      await expect.poll(() => localFileCopy(page, share.id)).toBe(name);
      await expect(link).toHaveCount(1);
      shares.push({ ...share, url: await link.getAttribute("href") });
    }

    const [first, second] = shares;
    await page.locator(`nav a[href="/files/${first.id}"]`).click();
    await expect(page.locator("#fileList a")).toHaveCount(1);
    await expect(page.locator("#fileList a")).toHaveAttribute("href", first.url);
    const deletingTab = await receiver.context.newPage();
    await deletingTab.goto(application.baseURL + "/files/" + first.id);
    await deletingTab.getByRole("button", { name: "Delete", exact: true }).click();
    await deletingTab.getByRole("button", { name: "Yes, delete it!" }).click();
    await expect(deletingTab).toHaveURL(application.baseURL + "/");
    await expect(page.locator("#fileList a")).toHaveCount(0);
    await page.getByRole("link", { name: "Home", exact: true }).click();
    await expect(page.locator("#fileList a")).toHaveCount(1);
    expect(await localFileCopy(page, first.id)).toBeNull();
    expect(await page.evaluate(url => fetch(url).then(() => true, () => false), first.url)).toBe(false);
    expect(await page.evaluate(url => fetch(url).then(r => r.text()), second.url)).toBe(second.filename);

    const download = page.waitForEvent("download");
    await input.fill(first.token);
    await input.press("Enter");
    expect((await download).suggestedFilename()).toBe(first.filename);
    await expect(page.locator("#fileList a")).toHaveCount(2);
    await expect.poll(() => localFileCopy(page, first.id)).toBe(first.filename);
    const key = `w2w:v2:share:file:${first.id}`;
    expect(await redis.del(key)).toBe(1);
    await page.locator(`nav a[href="/files/${first.id}"]`).click();
    await page.getByRole("button", { name: "Restore and share" }).click();
    await expect(page.getByRole("button", { name: "Seed", exact: true })).toBeVisible();
    expect(await redis.exists(key)).toBe(1);
  } finally {
    await redis.quit();
    await receiver.stop();
    await sender.stop();
    await tracker.stop();
  }
});

for (const entry of ["token", "detail"]) test(`deleting a file supersedes its pending ${entry} receive`, async ({ browser, application }) => {
  test.setTimeout(90000);
  const tracker = await startTracker();
  const peer = await localPeerContext(browser, application, tracker);
  let release;
  try {
    const manager = await peer.context.newPage();
    await manager.goto(application.baseURL + "/new");
    await manager.getByRole("button", { name: /New File/ }).click();
    const published = manager.waitForResponse(response => /\/api\/[^/]+\/token$/.test(response.url()));
    const name = `pending-${entry}.txt`;
    await manager.locator("#fileInput").setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from(name) });
    const { share } = await (await published).json();

    const stale = await peer.context.newPage();
    const detail = application.baseURL + "/files/" + share.id;
    const localId = () => manager.evaluate(id => JSON.parse(localStorage.getItem("w2w.files.v1") || "[]")
      .find(file => file.shareId === id)?.id ?? null, share.id);
    // Retain the original WebTorrent seed so an explicit retry can export the
    // real bytes immediately, independently of peer discovery timing.
    await expect(manager.getByRole("button", { name: "Delete", exact: true })).toBeEnabled();
    const original = await localId();
    expect(original).toBeTruthy();
    await stale.goto(entry === "detail" ? detail : application.baseURL + "/");

    let lookup;
    const gate = new Promise(resolve => { release = resolve; });
    const received = new Promise(resolve => { lookup = resolve; });
    const endpoint = entry === "detail" ? "**/api/files?shareId=*&verify=1" : "**/api/new/token";
    await stale.route(endpoint, async route => {
      const response = await route.fetch();
      lookup((await response.json()).share);
      await gate;
      await route.fulfill({ response });
    }, { times: 1 });
    async function submitToken(page) {
      const input = page.getByRole("textbox", { name: "Share token" });
      await input.fill(share.token);
      await input.press("Enter");
    }
    const unexpected = [];
    stale.on("download", download => unexpected.push(download.suggestedFilename()));
    if (entry === "detail") await stale.getByRole("button", { name: "Receive file" }).click();
    else await submitToken(stale);
    expect((await received).id).toBe(share.id);

    await manager.getByRole("button", { name: "Delete", exact: true }).click();
    await manager.getByRole("button", { name: "Yes, delete it!" }).click();
    await expect(manager).toHaveURL(application.baseURL + "/");
    expect(await localId()).toBeNull();

    async function receiveAgain() {
      const downloaded = manager.waitForEvent("download", { timeout: 45000 });
      await submitToken(manager);
      expect(await readFile(await (await downloaded).path(), "utf8")).toBe(name);
      await expect.poll(() => localFileCopy(manager, share.id)).toBe(name);
      const replacement = await localId();
      expect(replacement).toBeTruthy();
      expect(replacement).not.toBe(original);
      return replacement;
    }

    // The token response sees a missing record. The detail response instead
    // sees a replacement that a later, explicit receive has already completed.
    const replacement = entry === "detail" ? await receiveAgain() : null;
    const finished = stale.waitForResponse(endpoint);
    release();
    await (await finished).finished();
    if (entry === "token") await expect(stale.getByRole("textbox", { name: "Share token" })).toHaveAttribute("aria-busy", "false");
    await stale.waitForLoadState("networkidle");
    expect(await localId()).toBe(replacement);
    await expect(stale.locator(".transfer-status")).toHaveCount(0);
    await expect(stale.locator("#fileList a")).toHaveCount(0);
    expect(unexpected).toEqual([]);
    if (entry === "token") {
      expect(await localFileCopy(manager, share.id)).toBeNull();
      await receiveAgain();
    }
    expect(peer.pageErrors).toEqual([]);
  } finally {
    release?.();
    await peer.stop();
    await tracker.stop();
  }
});

test("a public file URL remains readable when the browser cannot write file history", async ({ page, application }) => {
  const hash = "7".repeat(40);
  const response = await page.request.post(application.baseURL + "/api/new/token", { form: {
    intent: "acquireToken", magnet: `magnet:?xt=urn:btih:${hash}`, filename: "shared.txt", filesize: "7",
  } });
  expect(response.ok()).toBe(true);
  await page.addInitScript(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key === "w2w.files.v1") throw new DOMException("Storage full", "QuotaExceededError");
      return setItem.call(this, key, value);
    };
  });
  await page.goto(application.baseURL + "/files/" + hash);
  await expect(page.getByRole("heading", { name: /shared.txt/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Receive file" })).toBeEnabled();
  await expect(page.getByText("This share is available, but this browser could not save it to your history.")).toBeVisible();
  await expect(page.locator("nav a")).toHaveCount(0);
});

for (const editor of [false, true]) test(`a recycled token cannot be copied from an open file ${editor ? "editor" : "detail"} page`, async ({ page, context, application }) => {
  const hash = (editor ? "9" : "8").repeat(40);
  const result = await page.request.post(application.baseURL + "/api/new/token", { form: {
    intent: "acquireToken", magnet: `magnet:?xt=urn:btih:${hash}`, filename: "before.txt", filesize: "8",
  } });
  expect(result.ok()).toBe(true);
  const share = (await result.json()).share;
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: application.baseURL });
  await page.goto(application.baseURL + "/files/" + hash + (editor ? "/edit" : ""));
  const copy = editor ? page.getByRole("button", { name: "Copy token" }) : page.locator(".file-title-copy[role=button]");
  await expect(copy).toBeEnabled();
  await copy.click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(share.token);
  await page.evaluate(() => navigator.clipboard.writeText("untouched"));
  const redis = new Redis(application.redis);
  try {
    await redis.set(`w2w:v2:token:${share.token}`, JSON.stringify({ kind: "file", id: "f".repeat(40) }), "KEEPTTL");
    await copy.click();
    await expect(page.getByText("Could not verify and copy the token. Reopen this share and try again.")).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("untouched");
    if (editor) {
      await expect(copy).toBeDisabled();
      await expect(page.getByRole("textbox", { name: "Token", exact: true })).toHaveValue("");
    }
  } finally {
    await redis.set(`w2w:v2:token:${share.token}`, JSON.stringify({ kind: "file", id: hash }), "KEEPTTL");
    await redis.quit();
  }
});

test("a first-time visitor receives a file from its public URL and an offline seed notification cannot copy a stale code", async ({ browser, application }) => {
  test.setTimeout(90000);
  const tracker = await startTracker();
  const sender = await localPeerContext(browser, application, tracker);
  const receiver = await localPeerContext(browser, application, tracker);
  try {
    await sender.context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: application.baseURL });
    const send = await sender.context.newPage();
    await send.goto(application.baseURL + "/new");
    await send.getByRole("button", { name: /New File/ }).click();
    await send.evaluate(() => navigator.clipboard.writeText("untouched"));
    await send.route("**/api/files?shareId=*&verify=1", route => route.abort("internetdisconnected"));
    const published = send.waitForResponse(response => /\/api\/[^/]+\/token$/.test(response.url()));
    const bytes = Buffer.from("Receive directly from the shared URL");
    await send.locator("#fileInput").setInputFiles({ name: "direct.txt", mimeType: "text/plain", buffer: bytes });
    const { share } = await (await published).json();
    await send.locator("[data-sonner-toast]").getByRole("button", { name: "Copy token" }).click();
    await expect(send.getByText("Could not verify and copy the token. Reopen this share and try again.")).toBeVisible();
    expect(await send.evaluate(() => navigator.clipboard.readText())).toBe("untouched");

    const receive = await receiver.context.newPage();
    await receive.goto(application.baseURL + "/files/" + share.id);
    await expect(receive.getByRole("button", { name: "Seed", exact: true })).toBeEnabled();
    await expect(receive.getByRole("button", { name: "Delete", exact: true })).toBeEnabled();
    const download = receive.waitForEvent("download", { timeout: 45000 });
    await receive.getByRole("button", { name: "Receive file" }).click();
    expect(await readFile(await (await download).path())).toEqual(bytes);
    const link = receive.getByRole("link", { name: "Download direct.txt", exact: true });
    const manual = receive.waitForEvent("download");
    await link.click();
    expect(await readFile(await (await manual).path())).toEqual(bytes);
    expect(await receive.evaluate(() => JSON.parse(localStorage.getItem("w2w.files.v1")).length)).toBe(1);
    expect(receiver.pageErrors).toEqual([]);
  } finally {
    await receiver.stop();
    await sender.stop();
    await tracker.stop();
  }
});

test("each file in a received torrent can be saved again from its share page", async ({ browser, application }) => {
  test.setTimeout(90000);
  const tracker = await startTracker();
  const sender = await localPeerContext(browser, application, tracker);
  const receiver = await localPeerContext(browser, application, tracker);
  try {
    const seed = await sender.context.newPage();
    await seed.goto(application.baseURL);
    await seed.route("**/test-torrent-peer.js", route => route.fulfill({
      contentType: "text/javascript",
      path: fileURLToPath(new URL("../../node_modules/webtorrent/dist/webtorrent.min.js", import.meta.url)),
    }));
    const metadata = await seed.evaluate(async () => {
      const { default: WebTorrent } = await import("/test-torrent-peer.js");
      const client = new WebTorrent();
      const files = ["left", "right"].map(folder => {
        const file = new File([folder], "notes.txt");
        Object.defineProperty(file, "fullPath", { value: `collection/${folder}/notes.txt` });
        return file;
      });
      const torrent = await new Promise((resolve, reject) => {
        client.on("error", reject);
        client.seed(files, { name: "collection", announce: ["wss://tracker.test/announce"] }, resolve).on("error", reject);
      });
      return { magnet: torrent.magnetURI, filename: torrent.name, filesize: String(torrent.length) };
    });
    const response = await seed.request.post(application.baseURL + "/api/new/token", { form: { intent: "acquireToken", ...metadata } });
    expect(response.ok()).toBe(true);
    const { share } = await response.json();
    const page = await receiver.context.newPage();
    await page.goto(application.baseURL + "/files/" + share.id);
    await page.getByRole("button", { name: "Receive file" }).click();
    const links = page.locator("#fileList a");
    await expect(links).toHaveCount(2, { timeout: 45000 });
    await page.getByRole("button", { name: "Receive file" }).click();
    for (const folder of ["left", "right"]) {
      const link = links.filter({ hasText: `${folder}/notes.txt` });
      const fileURL = await link.getAttribute("href");
      const manual = page.waitForEvent("download", { predicate: download => download.url() === fileURL });
      await link.click();
      const downloaded = await manual;
      expect(downloaded.suggestedFilename()).toBe("notes.txt");
      expect(await readFile(await downloaded.path(), "utf8")).toBe(folder);
    }
    await expect(links).toHaveCount(2);
    expect(receiver.pageErrors).toEqual([]);
  } finally {
    await receiver.stop();
    await sender.stop();
    await tracker.stop();
  }
});

test("permanent removal stops a seed in another tab and clears only its pieces, with retry on storage failure", async ({ browser, application }, testInfo) => {
  const tracker = await startTracker();
  const sender = await localPeerContext(browser, application, tracker);
  const redis = new Redis(application.redis);
  try {
    const seed = await sender.context.newPage();
    await seed.goto(application.baseURL + "/new");
    await seed.getByRole("button", { name: /New File/ }).click();
    const contents = "A local file never sent to cloud storage";
    await seed.locator("#fileInput").setInputFiles({ name: "private.txt", mimeType: "text/plain", buffer: Buffer.from(contents) });
    await expect(seed).toHaveURL(/\/files\/[a-f0-9]{40}/);
    const id = new URL(seed.url()).pathname.split("/")[2];
    const legacyDir = "private.txt - " + id.slice(0, 8);
    const cacheNames = page => page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const entries = [];
      for await (const name of root.keys()) entries.push(name);
      return entries;
    });
    await expect(seed.locator(".transfer-status")).toContainText("Seeding");
    expect(await localFileCopy(seed, id)).toBe(contents);
    expect(await cacheNames(seed)).not.toContain(legacyDir);
    // Simulate the chunk cache left by the previous browser build.
    await seed.evaluate(async ({ legacyDir, contents }) => {
      const root = await navigator.storage.getDirectory();
      await root.getDirectoryHandle("unrelated", { create: true });
      const dir = await root.getDirectoryHandle(legacyDir, { create: true });
      const handle = await dir.getFileHandle("0", { create: true });
      const stream = await handle.createWritable();
      await stream.write(contents);
      await stream.close();
    }, { legacyDir, contents });
    expect(await redis.del("w2w:v2:share:file:" + id)).toBe(1);
    const owner = await sender.context.newPage();
    await owner.goto(application.baseURL + "/files/" + id);
    await expect(owner.getByRole("button", { name: "Restore and share" })).toBeEnabled();
    await owner.evaluate(() => {
      const directory = window.FileSystemDirectoryHandle.prototype;
      const remove = directory.removeEntry;
      directory.removeEntry = function () {
        directory.removeEntry = remove;
        return Promise.reject(new DOMException("Busy", "InvalidStateError"));
      };
    });
    const remove = owner.getByRole("button", { name: "Delete Permanently" });
    await remove.click();
    await expect(owner.getByText(/Could not finish clearing this file/)).toBeVisible();
    await expect(seed.locator(".transfer-status")).toHaveCount(0);
    expect(await localFileCopy(owner, id)).toBe(contents);
    expect(await cacheNames(owner)).toContain(legacyDir);
    await expect(remove).toBeEnabled();
    await remove.click();
    await expect(owner).toHaveURL(application.baseURL + "/");
    expect(await localFileCopy(owner, id)).toBeNull();
    await owner.reload();
    expect(await cacheNames(owner)).not.toContain(legacyDir);
    expect(await cacheNames(owner)).toContain("unrelated");
    await expect(seed.locator(".transfer-status")).toHaveCount(0);
    await owner.screenshot({ path: testInfo.outputPath("w2w-cleaned-browser.png") });
    expect(sender.pageErrors).toEqual([]);
  } finally {
    await redis.quit();
    await sender.stop();
    await tracker.stop();
  }
});

test("a full browser backup store never stalls seeding or hides the backup failure", async ({ browser, application }) => {
  const tracker = await startTracker();
  const sender = await localPeerContext(browser, application, tracker);
  try {
    const page = await sender.context.newPage();
    await page.goto(application.baseURL + "/new");
    await page.getByRole("button", { name: /New File/ }).click();
    await page.evaluate(() => {
      window.attemptedPieceWrites = 0;
      window.FileSystemFileHandle.prototype.createWritable = async () => {
        window.attemptedPieceWrites++;
        throw new DOMException("Full disk", "QuotaExceededError");
      };
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        if (String(args[1]).startsWith("file:")) throw new DOMException("Full disk", "QuotaExceededError");
        return put.apply(this, args);
      };
    });
    await page.locator("#fileInput").setInputFiles({
      name: "quota.txt", mimeType: "text/plain", buffer: Buffer.from("file data\n".repeat(18000)),
    });
    await expect(page).toHaveURL(/\/files\/[a-f0-9]{40}/);
    await expect(page.locator(".transfer-status")).toContainText("Seeding");
    await expect(page.getByText("The file was shared, but this browser could not save a backup.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Copy token", exact: true })).toBeVisible();
    expect(await page.evaluate(() => window.attemptedPieceWrites)).toBe(0);
    const id = new URL(page.url()).pathname.split("/")[2];
    expect(await localFileCopy(page, id)).toBeNull();
    expect(sender.pageErrors).toEqual([]);
  } finally {
    await sender.stop();
    await tracker.stop();
  }
});

test("Undo from a previous removal cannot undo a later permanent deletion", async ({ browser, application }) => {
  const tracker = await startTracker();
  const sender = await localPeerContext(browser, application, tracker);
  const redis = new Redis(application.redis);
  const share = async () => {
    const page = await sender.context.newPage();
    await page.goto(application.baseURL + "/new");
    await page.getByRole("button", { name: /New File/ }).click();
    await page.locator("#fileInput").setInputFiles({
      name: "again.txt", mimeType: "text/plain", buffer: Buffer.from("saved twice"),
    });
    await expect(page).toHaveURL(/\/files\/[a-f0-9]{40}/);
    return page;
  };
  try {
    const first = await share();
    const id = new URL(first.url()).pathname.split("/")[2];
    await first.getByRole("button", { name: "Delete", exact: true }).click();
    await first.getByRole("button", { name: "Yes, delete it!" }).click();
    const undo = first.getByRole("button", { name: "Undo", exact: true });
    await undo.hover();
    const second = await share();
    expect(await localFileCopy(second, id)).toBe("saved twice");
    expect(await redis.del("w2w:v2:share:file:" + id)).toBe(1);
    await second.goto(application.baseURL + "/files/" + id);
    await second.getByRole("button", { name: "Delete Permanently" }).click();
    await expect(second).toHaveURL(application.baseURL + "/");
    await undo.click();
    await expect(first.getByText(/can no longer be undone/)).toBeVisible();
    await expect(first.locator(`#sidebar nav a[href="/files/${id}"]`)).toHaveCount(0);
    expect(await localFileCopy(first, id)).toBeNull();
    expect(sender.pageErrors).toEqual([]);
  } finally {
    await redis.quit();
    await sender.stop();
    await tracker.stop();
  }
});

test("Cancel while waiting for a token releases the newly created seed", async ({ browser, application }) => {
  const tracker = await startTracker();
  const sender = await localPeerContext(browser, application, tracker);
  let finish;
  try {
    const page = await sender.context.newPage();
    await page.goto(application.baseURL + "/new");
    await page.getByRole("button", { name: /New File/ }).click();
    const hold = new Promise(resolve => { finish = resolve; });
    await page.route(/\/api\/[^/]+\/token$/, async route => {
      await hold;
      await route.abort().catch(() => {});
    });
    await page.locator("#fileInput").setInputFiles({ name: "cancel.txt", mimeType: "text/plain", buffer: Buffer.from("cancelled") });
    await expect(page.locator(".transfer-status")).toContainText("Seeding");
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page).toHaveURL(application.baseURL + "/");
    await expect(page.locator(".transfer-status")).toHaveCount(0);
    expect(await page.evaluate(async () => {
      const dir = await navigator.storage.getDirectory();
      for await (const name of dir.keys()) if (name.startsWith("cancel.txt - ")) return true;
      return false;
    })).toBe(false);
  } finally {
    finish?.();
    await sender.stop();
    await tracker.stop();
  }
});

test("an expired file with only a local backup can be restored, then permanently deleted", async ({ browser, application }) => {
  const tracker = await startTracker();
  const sender = await localPeerContext(browser, application, tracker);
  const redis = new Redis(application.redis);
  try {
    const seed = await sender.context.newPage();
    await seed.goto(application.baseURL + "/new");
    await seed.getByRole("button", { name: /New File/ }).click();
    await seed.locator("#fileInput").setInputFiles({ name: "orphan.txt", mimeType: "text/plain", buffer: Buffer.from("recover me") });
    await expect(seed).toHaveURL(/\/files\/[a-f0-9]{40}/);
    const id = new URL(seed.url()).pathname.split("/")[2];
    await seed.close();
    const page = await sender.context.newPage();
    await page.goto(application.baseURL + "/");
    for (const action of ["Restore and share", "Delete Permanently"]) {
      expect(await redis.del("w2w:v2:share:file:" + id)).toBe(1);
      await page.evaluate(() => localStorage.removeItem("w2w.files.v1"));
      await page.goto(application.baseURL + "/files/" + id);
      await expect(page.getByRole("button", { name: "Restore and share" })).toBeEnabled();
      await page.getByRole("button", { name: action }).click();
      if (action === "Restore and share") {
        await expect(page.getByRole("button", { name: "Seed", exact: true })).toBeVisible();
        expect(await localFileCopy(page, id)).toBe("recover me");
        await expect(page.locator(`nav a[href="/files/${id}"]`)).toHaveCount(1);
      }
    }
    await expect(page).toHaveURL(application.baseURL + "/");
    expect(await localFileCopy(page, id)).toBeNull();
  } finally {
    await redis.quit();
    await sender.stop();
    await tracker.stop();
  }
});

test("permanent deletion wins over a pending same-file upload but permits a fresh upload", async ({ browser, application }, testInfo) => {
  const tracker = await startTracker();
  const sender = await localPeerContext(browser, application, tracker);
  const redis = new Redis(application.redis);
  const contents = "Re-upload after deletion";
  const file = { name: "shared.txt", mimeType: "text/plain", buffer: Buffer.from(contents) };
  const newDraft = async () => {
    const tab = await sender.context.newPage();
    await tab.goto(application.baseURL + "/new");
    await tab.getByRole("button", { name: /New File/ }).click();
    await expect(tab.locator("#fileInput")).toBeAttached();
    return tab;
  };
  let release;
  try {
    const seed = await newDraft();
    await seed.locator("#fileInput").setInputFiles(file);
    await expect(seed).toHaveURL(/\/files\/[a-f0-9]{40}/);
    const id = new URL(seed.url()).pathname.split("/")[2];
    await expect.poll(() => localFileCopy(seed, id)).toBe(contents);
    await seed.close();

    const writer = await newDraft();
    const gate = new Promise(resolve => { release = resolve; });
    let published;
    await writer.route(/\/api\/[^/]+\/token$/, async route => {
      const response = await route.fetch();
      published = await response.json();
      await gate;
      await route.fulfill({ response });
    }, { times: 1 });
    await writer.locator("#fileInput").setInputFiles(file);
    await expect.poll(() => published?.share?.id).toBe(id);

    const key = `w2w:v2:share:file:${id}`;
    expect(await redis.del(key)).toBe(1);
    const expired = await sender.context.newPage();
    await expired.goto(application.baseURL + "/files/" + id);
    await expect(expired.getByRole("button", { name: "Restore and share" })).toBeEnabled();
    await expired.screenshot({ path: testInfo.outputPath("w2w-expired-file-before-delete.png") });
    await expired.getByRole("button", { name: "Delete Permanently" }).click();
    await expect(expired).toHaveURL(application.baseURL + "/");
    const history = () => expired.evaluate(() => JSON.parse(localStorage.getItem("w2w.files.v1") || "[]"));
    const expected = await history();
    expect(expected.every(row => row.shareId !== id)).toBe(true);
    expect(await localFileCopy(expired, id)).toBeNull();
    release();
    await expect(writer.getByText("This transfer stopped before the token arrived.")).toBeVisible();
    await expect(writer.getByText(/File seeded!/)).toHaveCount(0);
    expect(await localFileCopy(expired, id)).toBeNull();
    expect(await history()).toEqual(expected);
    expect(await redis.exists(key)).toBe(0);
    await expired.screenshot({ path: testInfo.outputPath("w2w-expired-file-after-delete.png") });

    const fresh = await newDraft();
    await fresh.locator("#fileInput").setInputFiles(file);
    await expect(fresh).toHaveURL(new RegExp("/files/" + id));
    await expect.poll(() => localFileCopy(fresh, id)).toBe(contents);
    expect((await history()).filter(row => row.shareId === id)).toHaveLength(1);
    expect(sender.pageErrors).toEqual([]);
  } finally {
    release?.();
    await redis.quit();
    await sender.stop();
    await tracker.stop();
  }
});

for (const reopen of [false, true]) test(`a delayed restore cannot revive a deleted file or replace its next record (reopen: ${reopen})`, async ({ browser, application }) => {
  const tracker = await startTracker();
  const sender = await localPeerContext(browser, application, tracker);
  const redis = new Redis({ host: application.redis.host, port: application.redis.port });
  let releaseResponse;
  try {
    const seed = await sender.context.newPage();
    await seed.goto(application.baseURL + "/new");
    await seed.getByRole("button", { name: /New File/ }).click();
    await seed.locator("#fileInput").setInputFiles({ name: "paused.txt", mimeType: "text/plain", buffer: Buffer.from("old copy") });
    await expect(seed).toHaveURL(/\/files\/[a-f0-9]{40}/);
    const id = new URL(seed.url()).pathname.split("/")[2];
    await expect.poll(() => localFileCopy(seed, id)).toBe("old copy");
    await seed.close();
    const key = `w2w:v2:share:file:${id}`;
    expect(await redis.del(key)).toBe(1);

    const a = await sender.context.newPage();
    const b = await sender.context.newPage();
    const url = application.baseURL + "/files/" + id;
    await Promise.all([a.goto(url, { waitUntil: "networkidle" }), b.goto(url, { waitUntil: "networkidle" })]);
    const restore = a.getByRole("button", { name: "Restore and share" });
    await expect(restore).toBeEnabled();
    await expect(b.getByRole("button", { name: "Delete Permanently" })).toBeEnabled();

    let notifyPublished;
    const published = new Promise(resolve => { notifyPublished = resolve; });
    const gate = new Promise(resolve => { releaseResponse = resolve; });
    await a.route("**/api/files", async route => {
      if (route.request().postData()?.includes("intent=publish")) {
        const response = await route.fetch();
        notifyPublished(response.status());
        await gate;
        await route.fulfill({ response });
      } else await route.continue();
    });
    await restore.click();
    expect(await published).toBe(200);
    await b.getByRole("button", { name: "Delete Permanently" }).click();
    await expect(b).toHaveURL(application.baseURL + "/");
    expect(await localFileCopy(b, id)).toBeNull();
    if (reopen) {
      await b.goto(url);
      await expect(b.locator(".file-title-copy[role=button]")).toBeVisible();
      await b.getByRole("button", { name: "Add to favorites" }).click();
      await expect(b.getByRole("button", { name: "Remove from favorites" })).toBeVisible();
      await b.evaluate(id => new Promise((resolve, reject) => {
        const open = indexedDB.open("w2w.share-backups.v1");
        open.onsuccess = () => {
          const tx = open.result.transaction("copies", "readwrite");
          tx.objectStore("copies").put({ name: "replacement", entries: [{ name: "replacement", blob: new Blob(["replacement copy"]) }] }, "file:" + id);
          tx.oncomplete = () => { open.result.close(); resolve(); };
          tx.onabort = () => reject(tx.error);
        };
        open.onerror = () => reject(open.error);
      }), id);
    }
    const history = () => b.evaluate(() => JSON.parse(localStorage.getItem("w2w.files.v1") || "[]")
      .map(({ id, shareId, favorite }) => ({ id, shareId, favorite })));
    const expected = await history();
    releaseResponse();
    await expect(a.getByText("The browser record changed while restoring.")).toBeVisible();
    expect(await history()).toEqual(expected);
    expect(await localFileCopy(b, id)).toBe(reopen ? "replacement copy" : null);
  } finally {
    releaseResponse?.();
    await redis.quit();
    await sender.stop();
    await tracker.stop();
  }
});
