/**
 * test/corpus.test.mjs — determinism, size, distribution and zero-PII guarantees.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  generateRows,
  toCsv,
  sha256,
  SEED,
  TOTAL,
  CLASS_COUNTS,
  DISPOSABLE_DOMAINS,
  ROLE_PREFIXES,
  sinkholeDomains,
} from "../scripts/generate-corpus.mjs";

const EMAIL_RE = /^[^\s@"]+@[^\s@]+\.[^\s@]+$/;

test("corpus is deterministic: two generations are byte-identical", () => {
  const a = toCsv(generateRows());
  const b = toCsv(generateRows());
  assert.equal(a, b);
  assert.equal(sha256(Buffer.from(a)), sha256(Buffer.from(b)));
});

test("corpus has exactly 10,000 rows in the required classes", () => {
  const rows = generateRows();
  assert.equal(rows.length, TOTAL);
  const counts = {};
  for (const r of rows) counts[r.klass] = (counts[r.klass] || 0) + 1;
  assert.deepEqual(counts, CLASS_COUNTS);
});

test("every valid/role/disposable/nxdomain address is well-formed", () => {
  const rows = generateRows().filter((r) => r.klass !== "syntax_invalid");
  for (const r of rows) assert.match(r.email, EMAIL_RE, `malformed: ${r.email}`);
});

test("syntax_invalid rows are genuinely malformed", () => {
  const bad = generateRows().filter((r) => r.klass === "syntax_invalid");
  assert.equal(bad.length, CLASS_COUNTS.syntax_invalid);
  for (const r of bad) {
    const malformed =
      !r.email.includes("@") ||
      /@@/.test(r.email) ||
      r.email.startsWith("@") ||
      r.email.endsWith("@") ||
      /\s/.test(r.email) ||
      r.email.includes('"') ||
      r.email.endsWith(".");
    assert.ok(malformed, `expected malformed, got ${r.email}`);
  }
});

test("zero-PII: every domain is a sinkhole/RFC2606/disposable-list entry — no third-party private inboxes", () => {
  const sink = new Set(sinkholeDomains());
  const disposable = new Set(DISPOSABLE_DOMAINS);
  const rows = generateRows().filter((r) => r.klass !== "syntax_invalid");
  for (const r of rows) {
    const domain = r.email.split("@")[1];
    const domainOk =
      sink.has(domain) ||
      disposable.has(domain) ||
      domain.endsWith(".invalid") ||
      domain.endsWith(".test");
    assert.ok(domainOk, `unexpected non-allowlisted domain: ${domain}`);
  }
});

test("role class uses only documented role prefixes", () => {
  const roles = generateRows().filter((r) => r.klass === "role");
  for (const r of roles) {
    const local = r.email.split("@")[0].replace(/\d+$/, "");
    assert.ok(ROLE_PREFIXES.includes(local), `unexpected role prefix: ${local}`);
  }
});

test("CSV has header + stable column order", () => {
  const csv = toCsv(generateRows({ total: 3, counts: { valid: 1, role: 1, disposable: 1, nxdomain: 0, syntax_invalid: 0 } }));
  const lines = csv.trim().split("\n");
  assert.equal(lines[0], "email,class");
  assert.equal(lines.length, 4);
});

test("BENCH_TEST_DOMAINS env override is honoured", () => {
  const custom = sinkholeDomains("my-sink.test, my-sink.example ");
  assert.deepEqual(custom, ["my-sink.test", "my-sink.example"]);
  const rows = generateRows({ seed: SEED });
  assert.ok(rows.length > 0);
});
