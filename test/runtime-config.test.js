import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const appPath = new URL("../src/app.js", import.meta.url).href;
const constantsPath = new URL("../src/constants/notifications.js", import.meta.url).href;

test("an entry process reads non-default .env values before building the app", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pharmacy-env-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, ".env"), [
    "API_RATE_LIMIT_WINDOW_MS=66000",
    "API_RATE_LIMIT_MAX=1",
    "EXPIRY_ALERT_DAYS=11",
    "AUDIT_LOG_RETENTION_DAYS=17",
    "",
  ].join("\n"));
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("DOTENV_") || ["API_RATE_LIMIT_WINDOW_MS", "API_RATE_LIMIT_MAX",
      "EXPIRY_ALERT_DAYS", "AUDIT_LOG_RETENTION_DAYS"].includes(key)) delete env[key];
  }
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { once } from "node:events";
    import { createApp } from ${JSON.stringify(appPath)};
    import { DEFAULT_EXPIRY_ALERT_DAYS, AUDIT_LOG_RETENTION_SECONDS } from ${JSON.stringify(constantsPath)};
    assert.equal(DEFAULT_EXPIRY_ALERT_DAYS, 11);
    assert.equal(AUDIT_LOG_RETENTION_SECONDS, 17 * 86400);
    const server = createApp().listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const base = "http://127.0.0.1:" + server.address().port + "/api/v1";
      const first = await fetch(base + "/__test_missing");
      assert.equal(first.status, 404);
      assert.equal(first.headers.get("ratelimit-policy"), "1;w=66");
      assert.equal((await fetch(base + "/__test_missing")).status, 429);
      for (let attempt = 0; attempt < 2; attempt++) {
        const live = await fetch(base + "/health");
        assert.equal(live.status, 200);
        const ready = await fetch(base + "/ready");
        assert.equal(ready.status, 503);
        assert.deepEqual((await ready.json()).data, { database: { connected: false } });
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  `], { cwd, env, encoding: "utf8", timeout: 10_000 });
  assert.equal(child.status, 0, child.error?.message ?? child.stdout + child.stderr);
});

test("non-positive audit retention is rejected at startup instead of expiring every new log", () => {
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `import ${JSON.stringify(constantsPath)}`], {
    env: { ...process.env, AUDIT_LOG_RETENTION_DAYS: "0" }, encoding: "utf8", timeout: 5_000,
  });
  assert.equal(child.status, 1);
  assert.match(child.stderr, /AUDIT_LOG_RETENTION_DAYS must be an integer/);
});
