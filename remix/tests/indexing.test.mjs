import assert from "node:assert/strict";
import test from "node:test";
import { createClient, startApplication } from "./helpers.mjs";

function protectedResponse(response, status) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(response.headers.get("link"), null);
}

async function documentHead(response, status) {
  protectedResponse(response, status);
  const html = await response.text();
  const head = html.match(/<head>(.*?)<\/head>/s)?.[1] ?? "";
  assert.equal(head.match(/name="robots"/g)?.length, 1);
  assert.match(head, /name="robots" content="noindex, nofollow"/);
  assert.doesNotMatch(head, /canonical/i);
  assert.match(head, /<title>W2W<\/title>/);
  assert.doesNotMatch(html, /api\.visitorbadge\.io/);
  return html;
}

test("production indexing and anonymous share isolation", async t => {
  const app = await startApplication();
  t.after(app.stop);
  const get = createClient(app.baseURL);
  const head = path => fetch(app.baseURL + path, { method: "HEAD", redirect: "manual" });

  await t.test("only clean and tracking-only homes nominate the public HTTPS URL", async () => {
    for (const path of ["/", "/?utm_source=test&utm_campaign=sample&gclid=abc"]) {
      const response = await get(path, null, { "X-Forwarded-Host": "unknown.invalid" });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("x-robots-tag"), null);
      assert.equal(response.headers.get("link"), null);
      const html = await response.text();
      const source = html.split("</head>")[0];
      assert.equal(source.match(/rel="canonical"/g)?.length, 1);
      assert.ok(source.includes('<link rel="canonical" href="https://w2w.space/"'));
      assert.doesNotMatch(source, /noindex|unknown\.invalid/);
      assert.match(html, /api\.visitorbadge\.io/);
      const asset = html.match(/href="(\/assets\/[^"]+\.css)"/)?.[1];
      assert.ok(asset);
      const css = await get(asset);
      assert.equal(css.status, 200);
      assert.match(css.headers.get("cache-control"), /immutable/);
      assert.equal(css.headers.get("x-robots-tag"), null);
    }
    assert.equal((await head("/")).headers.get("x-robots-tag"), null);
  });

  await t.test("real discovery files and real missing pages", async () => {
    const robots = await get("/robots.txt");
    assert.equal(robots.status, 200);
    assert.match(robots.headers.get("content-type"), /^text\/plain/);
    assert.equal((await robots.text()).trim(), "User-agent: *\nAllow: /\n\nSitemap: https://w2w.space/sitemap.xml");
    const sitemap = await get("/sitemap.xml");
    assert.equal(sitemap.status, 200);
    assert.match(sitemap.headers.get("content-type"), /xml/);
    const xml = await sitemap.text();
    assert.deepEqual(xml.match(/<loc>.*?<\/loc>/g), ["<loc>https://w2w.space/</loc>"]);
    for (const path of ["/unknown/route", "/token/not-a-token", "/index.html"]) {
      const response = await get(path);
      assert.equal(response.headers.get("location"), null);
      await documentHead(response, 404);
    }
  });

  await t.test("functional queries, UI, data and error responses are excluded", async () => {
    for (const path of [
      "/?token=", "/?utm_source=t&%74oken=bad", "/?shareId=x", "/?message=Deleted",
      "/?undoId=x&undoType=file", "/?q=test", "/?future=x", "/new", "/deleted",
      "/text-editor", "/files/local", "/files/local/edit", "/files/local/",
    ]) await documentHead(await get(path), 200);
    await documentHead(await get("/texts/missing"), 410);
    protectedResponse(await head("/?token=bad"), 200);
    protectedResponse(await get("/texts/missing.data"), 410);
    protectedResponse(await get("/files/local.data"), 200);
    protectedResponse(await get("/api/files?shareId=missing"), 404);
    protectedResponse(await get("/health"), 200);
    protectedResponse(await get("/api/files?ids=bad"), 400);
  });

  await t.test("valid links preserve temporary targets and content without a public title", async () => {
    const id = "c".repeat(40);
    const file = await get("/api/new/token", { intent: "acquireToken", magnet: "magnet:?xt=urn:btih:" + id });
    protectedResponse(file, 200);
    const { token } = await file.json();
    const redirect = await get("/token/" + token);
    protectedResponse(redirect, 302);
    const target = "/?token=" + token + "&shareId=" + id;
    assert.equal(redirect.headers.get("location"), target);
    await documentHead(await get(target), 200);
    await documentHead(await get("/files/" + id), 200);
    protectedResponse(await get("/api/files?shareId=" + id), 200);
    const write = await fetch(app.baseURL + "/api/new/text", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ intent: "restore", content: "fixture-first-line" }),
    });
    protectedResponse(write, 201);
    const text = await write.json();
    const route = "/texts/" + text.id;
    const alias = await get("/token/" + text.token);
    protectedResponse(alias, 302);
    assert.equal(alias.headers.get("location"), route);
    const html = await documentHead(await get(route), 200);
    assert.doesNotMatch(html.split("</head>")[0], /fixture-first-line/);
    const data = await get(route + ".data");
    protectedResponse(data, 200);
    assert.match(await data.text(), /fixture-first-line/);
    protectedResponse(await get("/token/" + text.token + ".data"), 202);
  });
});
