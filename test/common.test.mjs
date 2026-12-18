/**
 * test/common.test.mjs — sanitizer + stats guarantees.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  sanitize,
  assertSanitized,
  percentile,
  latencyStats,
} from "../scripts/lib/common.mjs";

const FAKE_KEY = "test-key-abcdefgh12345678";

test("percentile: linear interpolation on known arrays", () => {
  assert.equal(percentile([10, 20, 30, 40], 50), 25);
  assert.equal(percentile([10, 20, 30, 40], 0), 10);
  assert.equal(percentile([10, 20, 30, 40], 100), 40);
  assert.ok(Math.abs(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95) - 9.55) < 1e-9);
});

test("latencyStats computes p50/p95/p99/min/max", () => {
  const s = latencyStats([100, 200, 300, 400, 500]);
  assert.equal(s.n, 5);
  assert.equal(s.min_ms, 100);
  assert.equal(s.p50_ms, 300);
  assert.equal(s.max_ms, 500);
});

test("sanitize redacts API key material from strings and keys", () => {
  const input = {
    command: "BOUNCIFY_API_KEY=" + FAKE_KEY + " node bench.mjs",
    nested: { [FAKE_KEY + "_x"]: "value", url: "https://api.test/v1/verify?apikey=" + FAKE_KEY },
  };
  const out = JSON.stringify(sanitize(input, [FAKE_KEY]));
  assert.ok(!out.includes(FAKE_KEY), "secret leaked");
  assert.ok(out.includes("***REDACTED***"));
});

test("sanitize redacts email-shaped strings (defense in depth)", () => {
  const out = JSON.stringify(sanitize({ note: "checked alice@example.com twice" }, []));
  assert.ok(!out.includes("alice@example.com"));
  assert.ok(out.includes("[email-redacted]"));
});

test("assertSanitized throws on secret in output text", () => {
  assert.throws(() => assertSanitized(`{"command":"key=${FAKE_KEY}"}`, [FAKE_KEY]));
});

test("assertSanitized throws on email-shaped string in output text", () => {
  assert.throws(() => assertSanitized(`{"rows":"bob@example.org"}`, []));
});

test("assertSanitized passes on clean telemetry", () => {
  const clean = JSON.stringify({
    corpus_sha256: "abc123",
    bulk_status_distribution: { valid: 4200, invalid: 5800 },
    total_duration_sec: 431.2,
  });
  assert.doesNotThrow(() => assertSanitized(clean, [FAKE_KEY]));
});

test("requireApiKey reads BOUNCIFY_API_KEY_FILE (600-mode file) and trims it", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { requireApiKey } = await import("../scripts/lib/common.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-key-"));
  const keyFile = path.join(dir, "key");
  fs.writeFileSync(keyFile, "  bench-file-key-9f8e7d6c5b4a \n");
  fs.chmodSync(keyFile, 0o600);
  process.env.BOUNCIFY_API_KEY_FILE = keyFile;
  delete process.env.BOUNCIFY_API_KEY;
  assert.equal(requireApiKey(), "bench-file-key-9f8e7d6c5b4a");
  delete process.env.BOUNCIFY_API_KEY_FILE;
});
