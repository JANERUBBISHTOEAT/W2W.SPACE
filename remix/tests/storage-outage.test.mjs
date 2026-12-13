import assert from "node:assert/strict";
import { test } from "node:test";
import { startApplication } from "./helpers.mjs";

test("health and history status fail within the probe budget when disposable storage stops", async () => {
  const app = await startApplication();
  try {
    await app.redis.stop();
    const endpoints = [
      ["/health", {}],
      ["/api/files?ids=" + "f".repeat(40), {}],
      ["/api/texts/status", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: ["12345678-1234-4123-8123-123456789012"] }) }],
    ];
    await Promise.all(endpoints.map(async ([path, init]) => {
      const response = await fetch(app.baseURL + path, { ...init, signal: AbortSignal.timeout(3500) });
      assert.equal(response.status, 503, path);
      assert.equal(response.headers.get("cache-control"), "no-store");
      await response.json();
    }));
  } finally { await app.stop(); }
});
