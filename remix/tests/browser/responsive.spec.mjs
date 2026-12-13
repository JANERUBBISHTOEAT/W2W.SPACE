import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as base, expect } from "@playwright/test";
import Redis from "ioredis";
import { startApplication } from "../helpers.mjs";

const filename = "project-proposal-meeting-final-with-a-long-filename.pdf";
const textTitle = "Responsive shared text";
const test = base.extend({
  application: [async ({ browserName }, use) => {
    expect(["chromium", "webkit"]).toContain(browserName);
    const application = await startApplication();
    try { await use(application); } finally { await application.stop(); }
  }, { scope: "worker" }],
});
const seedTest = test.extend({
  context: async ({ context, browserName, playwright, contextOptions, headless, viewport, isMobile, hasTouch, colorScheme, reducedMotion }, use) => {
    if (browserName !== "webkit") return use(context);
    // WebKit cannot use OPFS in ephemeral contexts. A fresh persistent profile
    // exercises native file storage as in a regular Safari tab, without sharing
    // files or browser state with other tests.
    const profile = await mkdtemp(join(tmpdir(), "w2w-webkit-seed-"));
    let persistentContext;
    try {
      persistentContext = await playwright.webkit.launchPersistentContext(profile, {
        ...contextOptions, headless, viewport, isMobile, hasTouch, colorScheme, reducedMotion,
      });
      // Playwright's context instrumentation also records traces and failure
      // screenshots for launchPersistentContext; do not start a second trace.
      await use(persistentContext);
    } finally {
      try { await persistentContext?.close(); }
      finally { await rm(profile, { recursive: true, force: true }); }
    }
  },
});

async function localAssets(context, application) {
  const origin = new URL(application.baseURL).origin;
  await context.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin === origin || ["blob:", "data:"].includes(url.protocol)) return route.continue();
    return route.abort();
  });
  // Seeding local bytes does not require a remote tracker. Block announcements
  // while keeping the real WebTorrent client, hashing and seed lifecycle.
  await context.routeWebSocket(/^wss?:\/\//, route => route.close());
}

async function fixtures(context, application, { title = textTitle, token, notes = "" } = {}) {
  const publication = await fetch(application.baseURL + "/api/new/token", {
    method: "POST", body: new URLSearchParams({
      intent: "acquireToken", filename, filetype: "application/pdf", filesize: "12345",
      magnet: "magnet:?xt=urn:btih:9876543210abcdef9876543210abcdef98765432&dn=" + encodeURIComponent(filename),
    }),
  });
  expect(publication.status).toBe(200);
  const { share } = await publication.json();
  const creation = await fetch(application.baseURL + "/api/new/text", { method: "POST", redirect: "manual" });
  expect(creation.status).toBe(302);
  const textPath = creation.headers.get("location");
  const content = `# ${title}\nA saved text used to verify the editor does not shrink the sidebar.`;
  const save = await fetch(application.baseURL + textPath, {
    method: "POST", body: new URLSearchParams({ intent: "save", content }),
  });
  expect(save.status).toBe(200);
  const redis = new Redis({ host: application.redis.host, port: application.redis.port });
  let text;
  try {
    const key = "w2w:v2:share:text:" + textPath.split("/").pop();
    text = JSON.parse(await redis.get(key));
    if (token) {
      // Exercise the widest valid token without allocating thousands of shares.
      // Keep the real record and alias consistent for the normal loader/save path.
      const oldToken = text.token;
      text.token = token;
      await redis.multi()
        .del("w2w:v2:token:" + oldToken)
        .set(key, JSON.stringify(text), "KEEPTTL")
        .set("w2w:v2:token:" + token, JSON.stringify({ kind: "text", id: text.id }), "PX", await redis.pttl(key))
        .exec();
    }
  } finally { await redis.quit(); }
  const createdAt = new Date().toISOString();
  await context.addInitScript(({ share, text, createdAt, textTitle, notes }) => {
    if (!localStorage.getItem("w2w.files.v1")) {
      localStorage.setItem("w2w.files.v1", JSON.stringify([{
        id: "responsive-file", shareId: share.id, share, displayName: share.filename,
        notes, favorite: false, createdAt, direction: "seed",
      }]));
    }
    if (!localStorage.getItem("w2w.texts.v1")) {
      localStorage.setItem("w2w.texts.v1", JSON.stringify([{
        id: text.id, token: text.token, title: textTitle, lastAccessedAt: text.lastAccessedAt, createdAt,
      }]));
    }
  }, { share, text, createdAt, textTitle: title, notes });
  return { share, textPath, filePath: `/files/${share.id}` };
}

async function editorReady(page) {
  await expect(page.locator(".monaco-editor")).toBeVisible({ timeout: 20000 });
  await page.waitForFunction(() => globalThis.monaco?.editor?.getEditors().length === 1);
}

async function noHorizontalOverflow(page) {
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(page.viewportSize().width);
  await expect.poll(() => page.evaluate(() =>
    Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - innerWidth,
  )).toBeLessThanOrEqual(1);
  // The shell intentionally clips document overflow. Check its independently
  // scrolling content pane too, so a wide dropzone cannot hide off-screen.
  await expect.poll(() => page.locator("#detail").evaluate(element =>
    element.scrollWidth - element.clientWidth,
  )).toBeLessThanOrEqual(1);
}

async function noOuterVerticalScroll(page) {
  const detail = page.locator("#detail");
  await expect.poll(() => detail.evaluate(element => element.scrollHeight - element.clientHeight),
    { message: "content that fits must not create an outer vertical scroll range" }).toBeLessThanOrEqual(1);
  const moved = await detail.evaluate(element => {
    element.scrollTop = 100;
    const moved = element.scrollTop;
    element.scrollTop = 0;
    return moved;
  });
  expect(moved, "the fitting page stays still when scrolling is attempted").toBeLessThanOrEqual(1);
}

async function compactHomeFooter(page, safeAreaBottom = 0) {
  const footer = await page.locator(".footer").boundingBox();
  const gap = page.viewportSize().height - footer.y - footer.height;
  expect(gap, "footer keeps a small usable gutter above the viewport edge").toBeGreaterThanOrEqual(Math.max(12, safeAreaBottom) - 1);
  expect(gap, "footer does not leave an unnecessary blank band below the links").toBeLessThanOrEqual(Math.max(24, safeAreaBottom + 8) + 1);
}

async function insideContentWidth(page, locator) {
  await expect(locator).toBeVisible();
  const box = await locator.boundingBox();
  const content = await page.locator("#detail").boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(content.x - 1);
  expect(box.x + box.width).toBeLessThanOrEqual(content.x + content.width + 1);
}

async function insideViewport(page, locator) {
  await expect(locator).toBeVisible();
  const box = await locator.boundingBox();
  const viewport = page.viewportSize();
  expect(box.x).toBeGreaterThanOrEqual(-1);
  expect(box.y).toBeGreaterThanOrEqual(-1);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 1);
}

async function capture(page, testInfo, name) {
  const path = testInfo.outputPath(name + ".png");
  await page.screenshot({ path, fullPage: true, animations: "disabled" });
  await testInfo.attach(name, { path, contentType: "image/png" });
}

async function sidebarWidth(page) { return (await page.locator("#sidebar").boundingBox()).width; }

// These viewports run in touch contexts, so short landscape screens also use
// the phone navigation even when their width exceeds the portrait breakpoint.
const phoneViewport = ({ width, height }) => width < 768 || (width <= 1023 && height <= 500);
const portraitPhoneViewport = ({ width, height }) => width < 768 && height >= width;

async function phoneShell(page, { safeAreaTop = 0 } = {}) {
  await expect(page.locator("#sidebar")).toBeHidden();
  const portrait = portraitPhoneViewport(page.viewportSize());
  const header = page.locator("#mobile-header");
  await insideViewport(page, header);
  const headerBox = await header.boundingBox();
  expect(headerBox.height).toBeCloseTo((portrait ? 72 : 56) + safeAreaTop, 0);
  const detail = await page.locator("#detail").boundingBox();
  expect(detail.x).toBeCloseTo(0, 0);
  expect(detail.width).toBeCloseTo(page.viewportSize().width, 0);
  const search = page.locator("#mobile-search");
  const create = page.locator("#mobile-new");
  for (const control of [search, create]) {
    await insideViewport(page, control);
    const box = await control.boundingBox();
    expect(box.width).toBe(44);
    expect(box.height).toBe(44);
    if (portrait) {
      expect(box.y - headerBox.y - safeAreaTop).toBeGreaterThanOrEqual(12);
      expect(headerBox.y + headerBox.height - box.y - box.height).toBeGreaterThanOrEqual(12);
    }
  }
  expect((await search.boundingBox()).y).toBeCloseTo((await create.boundingBox()).y, 0);
  const shape = element => {
    const style = getComputedStyle(element);
    return { padding: style.padding, borderWidth: style.borderWidth, borderRadius: style.borderRadius, fontSize: style.fontSize };
  };
  expect(await search.evaluate(shape)).toEqual(await create.evaluate(shape));
  return detail;
}

async function transferEdges(page, { safeAreaTop = 0, safeAreaBottom = 0 } = {}) {
  const viewport = page.viewportSize();
  const status = page.locator(".transfer-status");
  expect(await status.evaluate(element => getComputedStyle(element).position)).toBe("fixed");
  await expect(page.locator('.transfer-status-label [role="status"]')).toContainText("Seeding");
  for (const selector of [".transfer-status-label", ".transfer-tape--top", ".transfer-tape--bottom"]) {
    await insideViewport(page, page.locator(selector));
  }
  // Decorative bands belong to the viewport edges, including the unsafe area.
  // Interactive controls still need to stay clear of the home indicator/notch.
  const top = await page.locator(".transfer-tape--top").boundingBox();
  const bottom = await page.locator(".transfer-tape--bottom").boundingBox();
  expect(top.y).toBeCloseTo(0, 0);
  expect(bottom.y + bottom.height).toBeCloseTo(viewport.height, 0);
  for (const tape of [top, bottom]) {
    expect(tape.x).toBeCloseTo(0, 0);
    expect(tape.width).toBeCloseTo(viewport.width, 0);
  }
  const label = await page.locator(".transfer-status-label").boundingBox();
  expect(label.y).toBeGreaterThanOrEqual(safeAreaTop);
  expect(label.y + label.height).toBeLessThanOrEqual(viewport.height - safeAreaBottom - 8);
  const home = page.locator("#sidebar > a");
  if (await home.isVisible()) {
    const text = await home.locator("h1").boundingBox();
    expect(bottom.y).toBeGreaterThanOrEqual(text.y + text.height);
  }
  const detail = page.locator("#detail");
  const scrollTop = await detail.evaluate(element => element.scrollTop);
  try {
    for (const control of await page.locator("#sidebar > a:visible, .footer a:visible").all()) {
      // Short screens can scroll the home content. Its scrollport must reserve
      // the fixed transfer card's space, so bringing a link into view also
      // makes it usable instead of leaving it behind the card.
      await control.scrollIntoViewIfNeeded();
      await insideViewport(page, control);
      const box = await control.boundingBox();
      if (await control.evaluate(element => !!element.closest(".footer"))) {
        const clip = await detail.boundingBox();
        expect(box.y).toBeGreaterThanOrEqual(clip.y - 1);
        expect(box.y + box.height).toBeLessThanOrEqual(clip.y + clip.height + 1);
      }
      expect(label.x >= box.x + box.width || label.x + label.width <= box.x
        || label.y >= box.y + box.height || label.y + label.height <= box.y,
      "transfer controls do not cover navigation links").toBe(true);
    }
  } finally {
    await detail.evaluate((element, value) => { element.scrollTop = value; }, scrollTop);
  }
}

async function dragSidebar(page, width) {
  const box = await page.getByRole("separator", { name: "Resize sidebar" }).boundingBox();
  expect(box).not.toBeNull();
  const startX = box.x + box.width / 2;
  const targetX = startX + width - await sidebarWidth(page);
  const y = box.y + Math.min(120, box.height / 2);
  await page.mouse.move(startX, y);
  await page.mouse.down();
  await page.mouse.move(targetX, y, { steps: 12 });
  await page.mouse.up();
}

test.describe("responsive layout", () => {
  test.use({ viewport: { width: 1440, height: 1000 } });
  test.beforeEach(async ({ context, application }) => {
    test.setTimeout(90000);
    await localAssets(context, application);
  });

  test("desktop sidebar resizes, collapses to typed icons and keeps its width in the text editor", async ({ page, context, application, browserName }, testInfo) => {
    const fixture = await fixtures(context, application);
    await page.goto(application.baseURL + fixture.filePath);
    const sidebar = page.locator("#sidebar");
    await expect(sidebar).toHaveAttribute("data-collapsed", "false");
    await expect.poll(() => sidebarWidth(page)).toBeCloseTo(288, 0);
    await noOuterVerticalScroll(page);
    await dragSidebar(page, 400);
    await expect.poll(() => sidebarWidth(page)).toBeGreaterThan(385);
    const expandedWidth = await sidebarWidth(page);
    await page.locator(`#sidebar nav a[href="${fixture.textPath}"]`).click();
    await editorReady(page);
    expect(await sidebarWidth(page)).toBeCloseTo(expandedWidth, 0);
    await insideViewport(page, page.getByRole("button", { name: "Save", exact: true }));
    await insideViewport(page, page.getByRole("button", { name: "Delete", exact: true }));
    await noHorizontalOverflow(page);
    await noOuterVerticalScroll(page);
    await capture(page, testInfo, `${browserName}-desktop-expanded-text`);

    await dragSidebar(page, 8);
    await expect(sidebar).toHaveAttribute("data-collapsed", "true");
    await expect.poll(() => sidebarWidth(page)).toBeCloseTo(64, 0);
    const collapsedSearch = page.locator("#sidebar .sidebar-search-button");
    const collapsedNew = page.locator("#sidebar .sidebar-new-form button");
    for (const control of [collapsedSearch, collapsedNew]) {
      await expect(control).toBeVisible();
      const box = await control.boundingBox();
      expect({ width: box.width, height: box.height }).toEqual({ width: 44, height: 44 });
    }
    expect((await collapsedNew.boundingBox()).x).toBe((await collapsedSearch.boundingBox()).x);
    const fileLink = page.locator(`#sidebar nav a[href="${fixture.filePath}"]`);
    await expect(fileLink.locator(".sidebar-file-icon.fa-file-pdf")).toBeVisible();
    await expect(fileLink.locator(".sidebar-entry-label")).toBeHidden();
    await expect(page.locator(`#sidebar nav a[href="${fixture.textPath}"] .sidebar-file-icon.fa-file-code`)).toBeVisible();
    await fileLink.hover();
    await expect(page.getByRole("tooltip")).toContainText(filename);
    await capture(page, testInfo, `${browserName}-desktop-collapsed-tooltip`);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await page.mouse.move(800, 800);
    await fileLink.focus();
    await expect(page.getByRole("tooltip")).toContainText(filename);
    await page.keyboard.press("Escape");
    await page.reload();
    await editorReady(page);
    await expect(sidebar).toHaveAttribute("data-collapsed", "true");
    expect(await sidebarWidth(page)).toBeCloseTo(64, 0);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("w2w.sidebar.v1")).collapsed)).toBe(true);

    await dragSidebar(page, 320);
    await expect(sidebar).toHaveAttribute("data-collapsed", "false");
    await expect.poll(() => sidebarWidth(page)).toBeGreaterThan(300);
    const separator = page.getByRole("separator", { name: "Resize sidebar" });
    await separator.focus();
    await separator.press("Home");
    await expect(sidebar).toHaveAttribute("data-collapsed", "true");
    await separator.press("ArrowRight");
    await expect(sidebar).toHaveAttribute("data-collapsed", "false");
    expect(await sidebarWidth(page)).toBeGreaterThanOrEqual(200);
    const restoredWidth = await sidebarWidth(page);
    await page.getByRole("link", { name: "Home", exact: true }).click();
    expect(await sidebarWidth(page)).toBeCloseTo(restoredWidth, 0);
    await noHorizontalOverflow(page);
    await noOuterVerticalScroll(page);
  });

  test("long text titles yield to toolbar controls at narrow and zoomed desktop widths", async ({ page, context, application, browserName }, testInfo) => {
    const title = "A very long shared text title that should truncate before it can displace controls".slice(0, 80);
    const fixture = await fixtures(context, application, { title, token: "654321" });
    await page.goto(application.baseURL + fixture.textPath);
    await editorReady(page);
    const titleInput = page.getByRole("textbox", { name: "Text filename", exact: true });
    const tokenInput = page.getByRole("textbox", { name: "Token", exact: true });
    await expect(titleInput).toHaveValue(title);
    await expect(titleInput).toBeEditable();
    await expect(tokenInput).toHaveValue("654321");
    const controls = [
      ["title", titleInput], ["token", tokenInput],
      ["copy", page.getByRole("button", { name: "Copy", exact: true })],
      ["language", page.getByRole("combobox", { name: "Select programming language" })],
      ["save", page.getByRole("button", { name: "Save", exact: true })],
      ["close", page.getByRole("button", { name: "Delete", exact: true })],
    ];
    const measureText = element => {
      const style = getComputedStyle(element);
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d");
      context.font = style.font;
      return {
        textWidth: context.measureText(element.value).width,
        availableWidth: element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
        overflow: style.textOverflow,
      };
    };
    const assertToolbar = async () => {
      await noHorizontalOverflow(page);
      const boxes = [];
      for (const [name, control] of controls) {
        await insideViewport(page, control);
        await insideContentWidth(page, control);
        let box = await control.boundingBox();
        if (name === "token") {
          // Copy intentionally sits in the token's right padding. Its hit target
          // must not cover the actual six digits or any other toolbar control.
          box = await control.evaluate(element => {
            const rect = element.getBoundingClientRect();
            const style = getComputedStyle(element);
            const scale = rect.width / element.offsetWidth;
            const left = (parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft)) * scale;
            const right = (parseFloat(style.borderRightWidth) + parseFloat(style.paddingRight)) * scale;
            return { x: rect.x + left, y: rect.y, width: rect.width - left - right, height: rect.height };
          });
        }
        boxes.push({ name, ...box });
      }
      for (let i = 0; i < boxes.length; i++) {
        for (const next of boxes.slice(i + 1)) {
          const current = boxes[i];
          const horizontal = Math.min(current.x + current.width, next.x + next.width) - Math.max(current.x, next.x);
          const vertical = Math.min(current.y + current.height, next.y + next.height) - Math.max(current.y, next.y);
          expect(horizontal > 1 && vertical > 1, `${current.name} overlaps ${next.name}`).toBe(false);
        }
      }
      const titleMetrics = await titleInput.evaluate(measureText);
      expect(titleMetrics.overflow).toBe("ellipsis");
      expect(titleMetrics.availableWidth).toBeGreaterThan(0);
      expect(titleMetrics.textWidth).toBeGreaterThan(titleMetrics.availableWidth);
      const tokenMetrics = await tokenInput.evaluate(measureText);
      expect(tokenMetrics.textWidth).toBeLessThanOrEqual(tokenMetrics.availableWidth + 1);
      const editorWidth = await page.locator("#text-editor-container").evaluate(element => element.clientWidth);
      const center = box => box.y + box.height / 2;
      if (editorWidth > 640) {
        for (const box of boxes) expect(Math.abs(center(box) - center(boxes[0])), `${box.name} remains on the first row`).toBeLessThanOrEqual(2);
      } else {
        expect(boxes.find(box => box.name === "save").y).toBeGreaterThanOrEqual(boxes[0].y + boxes[0].height);
      }
    };
    // Narrow CSS viewports model the usable space remaining after browser zoom;
    // resizing the sidebar also proves the breakpoint follows the editor itself.
    for (const width of [1100, 1000]) {
      await page.setViewportSize({ width, height: 900 });
      for (const sidebar of [200, 288, 480, 64]) {
        await test.step(`viewport ${width}, sidebar ${sidebar}`, async () => {
          await dragSidebar(page, sidebar === 64 ? 8 : sidebar);
          await expect.poll(() => sidebarWidth(page)).toBeCloseTo(sidebar, 0);
          await assertToolbar();
          if ((width === 1100 && sidebar === 288) || (width === 1000 && sidebar === 480)) {
            await capture(page, testInfo, `${browserName}-long-toolbar-${width}-sidebar-${sidebar}`);
          }
        });
      }
    }
    await page.setViewportSize({ width: 1100, height: 900 });
    await dragSidebar(page, 288);
    await page.evaluate(() => { document.documentElement.style.zoom = "1.1"; });
    await test.step("110 percent layout zoom", async () => {
      await assertToolbar();
      await capture(page, testInfo, `${browserName}-long-toolbar-110-percent`);
    });
  });

  test("keyboard and pasted tokens still submit on the home page", async ({ page, application, context }) => {
    await localAssets(context, application);
    const lookups = [];
    await page.route("**/api/new/token", async (route) => {
      lookups.push(new URLSearchParams(route.request().postData()).get("token"));
      await route.fulfill({ json: { intent: "acquireMagnet", magnet: null, type: null } });
    });
    const input = page.getByRole("textbox", { name: "Share token" });
    const receive = page.getByRole("button", { name: "Receive", exact: true });

    await page.goto(application.baseURL + "/?token=56");
    await expect.poll(() => [...lookups]).toEqual(["56"]);
    await input.fill("78");
    await input.press("Enter");
    await expect.poll(() => [...lookups]).toEqual(["56", "78"]);
    await expect(receive).toBeEnabled();

    await input.evaluate((element) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "90");
      element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    });
    await expect.poll(() => [...lookups]).toEqual(["56", "78", "90"]);
  });

  test.describe("touch viewports", () => {
    test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } });

    test("history search keeps the editor and its unsaved body open", async ({ page, context, application }) => {
      const { filePath, textPath } = await fixtures(context, application);
      await page.goto(application.baseURL + textPath);
      await editorReady(page);
      const unsaved = "An edit kept only in this tab";
      await page.evaluate(value => globalThis.monaco.editor.getEditors()[0].setValue(value), unsaved);
      const requests = [];
      page.on("request", req => {
        const { pathname } = new URL(req.url());
        if ((req.method() === "GET" && pathname.endsWith(".data")) || pathname === "/api/new/token") requests.push(pathname);
      });
      await page.locator("#mobile-search").click();
      const search = page.getByRole("searchbox", { name: "Search files" });
      await search.pressSequentially("Project");
      await search.press("Enter");
      await expect(search).toBeFocused();
      await expect(search).toHaveValue("Project");
      await expect(page).toHaveURL(application.baseURL + textPath);
      await expect(page.locator(`#sidebar nav a[href="${filePath}"]`)).toBeVisible();
      await expect(page.locator(`#sidebar nav a[href="${textPath}"]`)).toHaveCount(0);
      await search.fill("123456");
      await search.press("Escape");
      await expect(page.locator("#sidebar")).toBeHidden();
      expect(await page.evaluate(() => globalThis.monaco.editor.getEditors()[0].getValue())).toBe(unsaved);
      expect(requests).toEqual([]);
    });

    test("home history filters stay local across reload, Back and Forward", async ({ page, context, application }) => {
      const { filePath, textPath } = await fixtures(context, application);
      await page.goto(application.baseURL + "/?q=responsive");
      await page.locator("#mobile-search").click();
      const search = page.getByRole("searchbox", { name: "Search files" });
      await expect(search).toHaveValue("responsive");
      await expect(page.locator(`#sidebar nav a[href="${textPath}"]`)).toBeVisible();
      await expect(page.locator(`#sidebar nav a[href="${filePath}"]`)).toHaveCount(0);
      await page.locator("#sidebar > a").click();
      await page.locator("#mobile-search").click();
      await expect(search).toHaveValue("");
      await search.pressSequentially("project");
      await expect(search).toHaveValue("project");
      await expect(page).toHaveURL(application.baseURL + "/");
      await expect(page.locator(`#sidebar nav a[href="${filePath}"]`)).toBeVisible();
      await page.goBack();
      await expect(page).toHaveURL(application.baseURL + "/");
      await expect(search).toHaveValue("");
      await expect(page.locator("#sidebar nav li")).toHaveCount(2);
      await page.goForward();
      await expect(search).toHaveValue("project");
      await expect(page.locator(`#sidebar nav a[href="${textPath}"]`)).toHaveCount(0);
      await search.press("Backspace");
      await search.pressSequentially("tion");
      await expect(search).toHaveValue("projection");
      await expect(page).toHaveURL(application.baseURL + "/");
      await expect(page.locator("#sidebar nav li")).toHaveCount(0);
      const requests = [];
      page.on("request", request => requests.push([request.url(), request.headers().referer]));
      await page.reload();
      await page.locator("#mobile-search").click();
      await expect(search).toHaveValue("projection");
      expect(JSON.stringify(requests)).not.toContain("projection");
    });

    test("a tap receives short tokens without Return and coalesces six-digit auto-submit", async ({ page, context, application }) => {
      await localAssets(context, application);
      await page.setViewportSize({ width: 320, height: 568 });
      const lookups = [];
      let releaseLookup;
      const holdLookup = new Promise((resolve) => { releaseLookup = resolve; });
      await page.route("**/api/new/token", async (route) => {
        const token = new URLSearchParams(route.request().postData()).get("token");
        lookups.push(token);
        if (token === "123456") await holdLookup;
        await route.fulfill({ json: { intent: "acquireMagnet", magnet: null, type: null } });
      });
      await page.goto(application.baseURL);
      const input = page.getByRole("textbox", { name: "Share token" });
      const receive = page.getByRole("button", { name: "Receive", exact: true });
      await insideViewport(page, receive);
      await noHorizontalOverflow(page);
      await expect(input).toHaveAttribute("inputmode", "numeric");
      await expect(receive).toBeDisabled();
      await input.fill("12");
      await receive.tap();
      await expect(page.getByRole("status")).toHaveText("No share found. Check the token and try again.");
      expect(lookups).toEqual(["12"]);

      await page.clock.install();
      try {
        await input.fill("123456");
        await receive.tap();
        await expect(receive).toBeDisabled();
        await expect(page.getByRole("status")).toHaveText("Finding your share…");
        await page.clock.runFor(750);
        expect(lookups).toEqual(["12", "123456"]);
      } finally {
        releaseLookup();
      }
      await expect(receive).toBeEnabled();

      await input.fill("654321");
      await page.clock.runFor(750);
      await expect.poll(() => [...lookups]).toEqual(["12", "123456", "654321"]);
    });

    test("home fits the available height while long content can still scroll", async ({ page, context, application, browserName }, testInfo) => {
      const fixture = await fixtures(context, application, { notes: "A detailed note that must remain readable. ".repeat(300) });
      await context.addInitScript(() => {
        localStorage.setItem("w2w.sidebar.v1", JSON.stringify({ width: 288, collapsed: false }));
      });
      const viewports = [
        { name: "desktop", width: 1440, height: 1000 },
        { name: "tablet", width: 1024, height: 768 },
        // The CSS viewport remaining in a 1280x800 window at 110% zoom.
        { name: "zoom-110", width: 1164, height: 727 },
        { name: "expanded-landscape", width: 950, height: 536 },
        { name: "portrait", width: 390, height: 844 },
        { name: "short-landscape", width: 844, height: 390 },
      ];
      for (const viewport of viewports) {
        await test.step(`anonymous, ${viewport.name}`, async () => {
          await page.setViewportSize({ width: viewport.width, height: viewport.height });
          await page.goto(application.baseURL + "/");
          await expect(page.getByRole("button", { name: /sign in|log in|logout/i })).toHaveCount(0);
          await page.evaluate(() => document.fonts.ready);
          const collapsedStates = phoneViewport(viewport) ? [null] : [false, true];
          for (const collapsed of collapsedStates) {
            if (collapsed !== null) {
              const sidebar = page.locator("#sidebar");
              if (await sidebar.getAttribute("data-collapsed") !== String(collapsed)) await page.locator("#sidebar-toggle").click();
              await expect(sidebar).toHaveAttribute("data-collapsed", String(collapsed));
            }
            await noHorizontalOverflow(page);
            await noOuterVerticalScroll(page);
            await insideViewport(page, page.getByRole("textbox", { name: "Share token", exact: true }));
            for (const link of await page.locator(".footer a:visible").all()) await insideViewport(page, link);
            await compactHomeFooter(page);
            if (!collapsed) {
              await capture(page, testInfo, `${browserName}-home-fitting-anonymous-${viewport.name}`);
            }
          }
        });
      }

      if (browserName === "chromium") {
        const cdp = await context.newCDPSession(page);
        try {
          await page.setViewportSize({ width: 390, height: 844 });
          await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 0, right: 0, bottom: 34, left: 0 } });
          await noHorizontalOverflow(page);
          await noOuterVerticalScroll(page);
          await compactHomeFooter(page, 34);
          for (const link of await page.locator(".footer a:visible").all()) await insideViewport(page, link);
          await capture(page, testInfo, `${browserName}-home-compact-footer-safe-area`);
        } finally {
          await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: {} });
          await cdp.detach();
        }
      }

      // An overflow:hidden workaround would strand this real file metadata.
      await page.setViewportSize({ width: 390, height: 700 });
      await page.goto(application.baseURL + fixture.filePath);
      await expect(page.locator(".file-notes")).toBeVisible();
      const detail = page.locator("#detail");
      expect(await detail.evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(100);
      await page.getByRole("button", { name: "Delete", exact: true }).scrollIntoViewIfNeeded();
      expect(await detail.evaluate(element => element.scrollTop)).toBeGreaterThan(100);
      await insideViewport(page, page.getByRole("button", { name: "Delete", exact: true }));
      await capture(page, testInfo, `${browserName}-long-file-content-scrolls`);
    });

    test("phone, landscape and tablet pages fit without squeezing the sidebar", async ({ page, context, application, browserName }, testInfo) => {
      const fixture = await fixtures(context, application);
      for (const viewport of [{ width: 390, height: 844 }, { width: 844, height: 390 }, { width: 1024, height: 768 }]) {
        await page.setViewportSize(viewport);
        await page.goto(application.baseURL + fixture.filePath);
        const phone = phoneViewport(viewport);
        if (phone) await phoneShell(page);
        else await expect.poll(() => sidebarWidth(page)).toBeCloseTo(288, 0);
        if (portraitPhoneViewport(viewport)) {
          const header = await page.locator("#mobile-header").boundingBox();
          const file = await page.locator("#contact").boundingBox();
          expect(file.y - header.y - header.height).toBeGreaterThanOrEqual(24);
        }
        await noHorizontalOverflow(page);
        if (viewport.height >= 700) await noOuterVerticalScroll(page);
        await insideViewport(page, page.getByRole("button", { name: "Seed", exact: true }));
        await capture(page, testInfo, `${browserName}-file-${viewport.width}x${viewport.height}`);
        if (phone) {
          const originalDetail = await page.locator("#detail").boundingBox();
          await page.locator("#mobile-sidebar-toggle").click();
          await expect(page.locator("#sidebar")).toHaveAttribute("data-mobile-open", "true");
          await expect.poll(() => sidebarWidth(page)).toBeCloseTo(Math.min(320, viewport.width - 48), 0);
          expect(await page.locator("#detail").boundingBox()).toEqual(originalDetail);
          await expect(page.getByRole("searchbox", { name: "Search files" })).toBeVisible();
          await expect(page.locator(".sidebar-backdrop")).toBeVisible();
          await page.touchscreen.tap(viewport.width - 10, Math.floor(viewport.height / 2));
          await expect(page.locator("#sidebar")).toHaveAttribute("data-mobile-open", "false");
          await page.locator("#mobile-search").click();
          await expect(page.locator("#q")).toBeFocused();
          expect(await page.locator("#detail").boundingBox()).toEqual(originalDetail);
          await page.keyboard.press("Escape");
          await expect(page.locator("#sidebar")).toHaveAttribute("data-mobile-open", "false");
          await expect(page.locator("#mobile-search")).toBeFocused();
          await page.locator("#mobile-sidebar-toggle").click();
        }
        await page.locator(`#sidebar nav a[href="${fixture.textPath}"]`).click();
        await editorReady(page);
        await expect(page.locator("#sidebar")).toHaveAttribute("data-mobile-open", "false");
        if (phone) await phoneShell(page);
        else expect(await sidebarWidth(page)).toBeCloseTo(288, 0);
        await insideViewport(page, page.getByRole("button", { name: "Save", exact: true }));
        await insideViewport(page, page.getByRole("button", { name: "Delete", exact: true }));
        await insideViewport(page, page.getByRole("combobox", { name: "Select programming language" }));
        const editorBox = await page.locator("#text-editor-wrapper").boundingBox();
        expect(editorBox.width).toBeGreaterThan(200);
        expect(editorBox.height).toBeGreaterThan(100);
        await noHorizontalOverflow(page);
        await noOuterVerticalScroll(page);
        await capture(page, testInfo, `${browserName}-text-${viewport.width}x${viewport.height}`);
        await page.getByRole("link", { name: "Home", exact: true }).click();
        await insideViewport(page, page.getByRole("textbox", { name: "Share token", exact: true }));
        await noHorizontalOverflow(page);
        if (phone) {
          await phoneShell(page);
          await capture(page, testInfo, `${browserName}-home-toolbar-${viewport.width}x${viewport.height}`);
        }
        await page.getByRole("button", { name: "New", exact: true }).click();
        await insideViewport(page, page.getByRole("button", { name: /New File/ }));
        await noHorizontalOverflow(page);
        if (viewport.height >= 700) await noOuterVerticalScroll(page);
        await page.getByRole("button", { name: /New File/ }).click();
        await expect(page.locator("#dropzone")).toBeVisible();
        await noHorizontalOverflow(page);
        for (const control of [
          page.locator("#dropzone"),
          page.getByRole("textbox", { name: "Filename", exact: true }),
          page.getByRole("textbox", { name: "Token", exact: true }),
          page.getByRole("textbox", { name: "File Link", exact: true }),
          page.getByRole("textbox", { name: "Notes", exact: true }),
        ]) await insideContentWidth(page, control);
      }

      // The mobile redesign must keep the text lifecycle usable through its
      // actual controls, not just fit static editor fixtures into the viewport.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator("#mobile-new").click();
      await page.getByRole("button", { name: /New Text/ }).click();
      await editorReady(page);
      await page.evaluate(() => {
        const editor = globalThis.monaco.editor.getEditors()[0];
        editor.setValue(Array.from({ length: 200 }, (_, index) => `Scrollable line ${index + 1}`).join("\n"));
        editor.revealLine(200);
      });
      await expect.poll(() => page.evaluate(() => globalThis.monaco.editor.getEditors()[0].getScrollTop())).toBeGreaterThan(100);
      await noOuterVerticalScroll(page);
      await page.evaluate(() => globalThis.monaco.editor.getEditors()[0].setValue("# Mobile saved note\nSaved from the phone toolbar."));
      const savedPath = new URL(page.url()).pathname;
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
      await capture(page, testInfo, `${browserName}-phone-saved-text-editor`);
      await page.locator("#mobile-sidebar-toggle").click();
      const savedLink = page.locator(`#sidebar nav a[href="${savedPath}"]`);
      await expect(savedLink).toBeVisible();
      await expect(savedLink).toContainText("Mobile saved note");
      await capture(page, testInfo, `${browserName}-phone-saved-text-history`);
      await page.locator("#sidebar-toggle").click();
      await expect(page.locator("#sidebar")).toBeHidden();

      await page.locator("#mobile-new").click();
      await page.getByRole("button", { name: /New Text/ }).click();
      await editorReady(page);
      const cancelledToken = await page.getByRole("textbox", { name: "Token", exact: true }).inputValue();
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(page).toHaveURL(application.baseURL + "/");
      const lookup = await page.request.post(application.baseURL + "/api/new/token", {
        form: { intent: "acquireMagnet", token: cancelledToken },
      });
      expect((await lookup.json()).type).toBeNull();
    });

    seedTest("real mobile seeding stays fixed and visible with versioned styles", async ({ page, context, application, browserName }, testInfo) => {
      const browserEvents = [];
      const record = event => { if (browserEvents.length < 100) browserEvents.push(event); };
      page.on("pageerror", error => record({ type: "pageerror", message: error.message, stack: error.stack }));
      page.on("console", message => {
        if (["error", "warning"].includes(message.type())) {
          record({ type: message.type(), message: message.text() });
        }
      });
      page.on("worker", worker => {
        record({ type: "worker", url: worker.url() });
        worker.on("close", () => record({ type: "worker-close", url: worker.url() }));
      });
      let legacyStyleRequests = 0;
      await context.route(/\/css\/(app|text-editor)\.css(?:\?.*)?$/, route => {
        legacyStyleRequests++;
        return route.fulfill({ contentType: "text/css", body: "body { display: flex; } #sidebar { width: 18rem; }" });
      });
      await page.goto(application.baseURL + "/new");
      await page.getByRole("button", { name: /New File/ }).click();
      try {
        const [published] = await Promise.all([
          page.waitForResponse(response => /\/api\/[^/]+\/token/.test(new URL(response.url()).pathname)
            && response.request().method() === "POST" && response.request().postData()?.includes("acquireToken"), { timeout: 30000 }),
          page.locator("#fileInput").setInputFiles({
            name: `${browserName}-mobile-seed.txt`, mimeType: "text/plain",
            buffer: Buffer.from("Actual mobile seeding fixture.\n".repeat(2048)),
          }),
        ]);
        expect(published.status()).toBe(200);
      } catch (error) {
        const diagnostics = await page.evaluate(async () => {
          const probe = async operation => {
            try {
              return await Promise.race([
                operation().then(() => "success"),
                new Promise(resolve => setTimeout(() => resolve("timed out"), 3000)),
              ]);
            } catch (error) { return { name: error.name, message: error.message, stack: error.stack }; }
          };
          const probes = {
            sha1: await probe(() => crypto.subtle.digest("SHA-1", new TextEncoder().encode("W2W seed diagnostic"))),
            opfs: await probe(() => navigator.storage.getDirectory()),
          };
          return { userAgent: navigator.userAgent, probes, capabilities: {
            secureContext: isSecureContext, opfs: !!navigator.storage?.getDirectory,
            nativeWritable: !!globalThis.FileSystemFileHandle?.prototype.createWritable,
          },
            transferStatus: document.querySelector(".transfer-status")?.textContent,
          };
        }).catch(error => ({ collectionError: error.message }));
        await testInfo.attach("real-seeding-diagnostics", {
          body: JSON.stringify({ browserEvents, ...diagnostics }, null, 2), contentType: "application/json",
        });
        throw error;
      }
      await expect(page.locator('.transfer-status-label [role="status"]')).toContainText("Seeding");
      expect(legacyStyleRequests).toBe(0);
      const styles = await page.locator('link[rel="stylesheet"]').evaluateAll(links => links.map(link => new URL(link.href).pathname));
      expect(styles.some(path => /^\/assets\/app-[^/]+\.css$/.test(path))).toBe(true);
      expect(styles.some(path => /^\/assets\/text-editor-[^/]+\.css$/.test(path))).toBe(true);
      const seeded = page.locator('[data-sonner-toast][data-removed="false"]').filter({ hasText: "File seeded!" });
      await expect(seeded).toBeVisible();
      await expect(seeded.locator("[data-close-button]")).toHaveCSS("opacity", "0");
      const home = page.getByRole("link", { name: "Home", exact: true });
      await expect.poll(async () => {
        const nav = await home.boundingBox();
        const notice = await seeded.boundingBox();
        return !!(notice && nav && notice.y >= nav.y + nav.height);
      }).toBe(true);
      await expect(seeded).toHaveCSS("opacity", "1");
      await page.screenshot({ path: testInfo.outputPath(`w2w-${browserName}-mobile-toast.png`), animations: "disabled" });
      await home.click();
      await expect(page.locator('.transfer-status-label [role="status"]')).toContainText("Seeding");
      for (const viewport of [
        { width: 390, height: 844 }, { width: 844, height: 390 },
        { width: 950, height: 536 }, { width: 1024, height: 574 },
        { width: 1024, height: 768 }, { width: 390, height: 700 },
      ]) {
        await page.setViewportSize(viewport);
        await transferEdges(page);
        if (phoneViewport(viewport)) {
          await phoneShell(page);
          await expect(page.locator(".transfer-status-hint")).toBeHidden();
        } else {
          expect((await page.locator("#sidebar").boundingBox()).x).toBeCloseTo(0, 0);
          expect((await page.locator("#detail").boundingBox()).x).toBeCloseTo(await sidebarWidth(page), 0);
        }
        await noHorizontalOverflow(page);
        await capture(page, testInfo, `${browserName}-seeding-${viewport.width}x${viewport.height}`);
      }
      if (browserName === "chromium") {
        // Real browser environment values reproduce Safari's non-zero bottom
        // inset; merely resizing Playwright's WebKit viewport leaves it at zero.
        const cdp = await context.newCDPSession(page);
        try {
          for (const { viewport, insets } of [
            { viewport: { width: 950, height: 536 }, insets: { top: 0, right: 0, bottom: 34, left: 0 } },
            { viewport: { width: 950, height: 650 }, insets: { top: 0, right: 0, bottom: 34, left: 0 } },
            { viewport: { width: 844, height: 390 }, insets: { top: 0, right: 0, bottom: 34, left: 0 } },
            { viewport: { width: 390, height: 844 }, insets: { top: 47, right: 0, bottom: 34, left: 0 } },
          ]) {
            await page.setViewportSize(viewport);
            await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets });
            await transferEdges(page, { safeAreaTop: insets.top, safeAreaBottom: insets.bottom });
            if (phoneViewport(viewport)) await phoneShell(page, { safeAreaTop: insets.top });
            await noHorizontalOverflow(page);
            await capture(page, testInfo, `${browserName}-seeding-safe-area-${viewport.width}x${viewport.height}`);
          }
        } finally {
          await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: {} });
          await cdp.detach();
        }
      }
      await page.setViewportSize({ width: 390, height: 844 });
      const pause = page.getByRole("button", { name: "Pause transfer animation", exact: true });
      await insideViewport(page, pause);
      const pauseBox = await pause.boundingBox();
      await page.touchscreen.tap(pauseBox.x + pauseBox.width / 2, pauseBox.y + pauseBox.height / 2);
      await expect(page.locator(".transfer-status")).toContainText("Seeding");
      expect(await page.locator(".transfer-tape--top").evaluate(element => getComputedStyle(element, "::before").animationPlayState)).toBe("paused");
      await page.getByRole("link", { name: "Home", exact: true }).click();
      await expect(page.locator(".transfer-status")).toContainText("Seeding");
      await page.emulateMedia({ reducedMotion: "reduce" });
      expect(await page.locator(".transfer-tape--top").evaluate(element => getComputedStyle(element, "::before").animationName)).toBe("none");
      await expect(page.getByRole("button", { name: "Resume transfer animation", exact: true })).toBeHidden();
    });
  });
});
