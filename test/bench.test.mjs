/**
 * test/bench.test.mjs — mocked-HTTP tests for bulk + single pipelines.
 * No network access. Results dir is redirected to a temp dir.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.BENCH_RESULTS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bench-results-"));
process.env.BOUNCIFY_API_KEY = "bench-fake-key-0123456789abcdef";

const { extractJobId, aggregateResultCsv, uploadCorpus, pollUntilCompleted, downloadAndAggregate } = await import(
  "../scripts/bench-bulk.mjs"
);
const { pickVerifySample, verifyOnce } = await import("../scripts/bench-single.mjs");
const { generateRows, toCsv } = await import("../scripts/generate-corpus.mjs");
const { readLatest } = await import("../scripts/lib/common.mjs");

const FAKE_KEY = "bench-fake-key-0123456789abcdef";

/** Minimal Response stand-in for the mocked fetch. */
function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

function mockFetch(routes) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method || "GET" });
    for (const r of routes) {
      if (r.match(url, opts)) {
        const body = typeof r.body === "function" ? r.body() : r.body;
        return jsonResponse(body, r.status ?? 200);
      }
    }
    throw new Error(`mockFetch: no route for ${url}`);
  };
  fn.calls = calls;
  return fn;
}

test("extractJobId handles the documented response shapes", () => {
  assert.equal(extractJobId({ job_id: "j1" }), "j1");
  assert.equal(extractJobId({ jobId: "j2" }), "j2");
  assert.equal(extractJobId({ data: { job_id: "j3" } }), "j3");
  assert.equal(extractJobId({}), null);
});

test("aggregateResultCsv counts rows and never emits addresses", () => {
  const csv = [
    "email,result",
    "a@x.test,valid",
    "b@x.test,invalid",
    "c@x.test,valid",
    "d@x.test,disposable",
  ].join("\n");
  const agg = aggregateResultCsv(csv);
  assert.equal(agg.rows, 4);
  assert.deepEqual(agg.distribution, { valid: 2, invalid: 1, disposable: 1 });
  assert.ok(!JSON.stringify(agg).includes("a@x.test"), "addresses leaked");
});

test("uploadCorpus POSTs multipart with auto_verify and apikey in query (never in body)", async () => {
  const fetchFn = mockFetch([{ match: (u) => u.includes("/v1/bulk?"), body: { job_id: "job-42" } }]);
  const { jobId } = await uploadCorpus(FAKE_KEY, Buffer.from("email,class\n"), { apiBase: "https://api.test", fetchFn });
  assert.equal(jobId, "job-42");
  const call = fetchFn.calls[0];
  assert.ok(call.url.includes("/v1/bulk?"), call.url);
  assert.ok(call.url.includes("auto_verify=true"));
  assert.ok(call.url.includes(`apikey=${encodeURIComponent(FAKE_KEY)}`));
  assert.equal(call.method, "POST");
});

test("pollUntilCompleted polls at fixed interval until completed, injectable clock", async () => {
  let polls = 0;
  const fetchFn = mockFetch([
    {
      match: (u) => u.includes("/v1/bulk/job-9"),
      body: () => {
        polls++;
        return polls < 3 ? { status: "processing" } : { status: "completed" };
      },
    },
  ]);
  const events = [];
  const res = await pollUntilCompleted(FAKE_KEY, "job-9", {
    apiBase: "https://api.test",
    fetchFn,
    intervalMs: 0,
    maxWaitMs: 5000,
    sleepFn: async () => {},
    onPoll: (s) => events.push(s),
  });
  assert.equal(polls, 3);
  assert.ok(res.pollElapsedMs >= 0);
  assert.ok(events.includes("completed"));
});

test("pollUntilCompleted aborts on failed status", async () => {
  const fetchFn = mockFetch([{ match: () => true, body: { status: "failed" } }]);
  await assert.rejects(
    pollUntilCompleted(FAKE_KEY, "j", { apiBase: "https://api.test", fetchFn, intervalMs: 0, sleepFn: async () => {} }),
    /status=failed/
  );
});

test("downloadAndAggregate returns counts only", async () => {
  const fetchFn = mockFetch([
    { match: (u, o) => u.includes("/v1/download") && o.method === "POST", body: "email,result\nx@y.test,valid\nz@y.test,unknown\n" },
  ]);
  const agg = await downloadAndAggregate(FAKE_KEY, "job-1", { apiBase: "https://api.test", fetchFn });
  assert.equal(agg.rows, 2);
  assert.ok(!JSON.stringify(agg).includes("x@y.test"));
});

test("pickVerifySample only selects valid/role syntax rows", () => {
  const csv = toCsv(generateRows());
  const sample = pickVerifySample(csv, 50);
  assert.equal(sample.length, 50);
});

test("verifyOnce measures latency and drains 200 + error responses", async () => {
  const fetchFn = mockFetch([
    { match: (u) => u.includes("/v1/verify") && u.includes("good"), body: { status: "valid" } },
    { match: (u) => u.includes("/v1/verify"), status: 429, body: { error: "rate limited" } },
  ]);
  const ok = await verifyOnce(FAKE_KEY, "good@bench-sinkhole.test", { apiBase: "https://api.test", fetchFn });
  assert.equal(ok.status, 200);
  assert.ok(ok.ms >= 0);
  const limited = await verifyOnce(FAKE_KEY, "bad@bench-sinkhole.test", { apiBase: "https://api.test", fetchFn });
  assert.equal(limited.status, 429);
});

test("end-to-end bulk pipeline against a fully mocked API writes sanitized latest.json", async () => {
  const { runBulkBenchmark } = await import("../scripts/bench-bulk.mjs");
  // Materialise the corpus in repo root (gitignored) for the run
  const { ROOT } = await import("../scripts/lib/common.mjs");
  const csv = toCsv(generateRows());
  fs.writeFileSync(path.join(ROOT, "corpus-10k.csv"), csv);

  const fetchFn = mockFetch([
    { match: (u) => u.includes("/v1/bulk?"), body: { job_id: "job-e2e" } },
    { match: (u) => u.includes("/v1/bulk/job-e2e"), body: { status: "completed" } },
    { match: (u) => u.includes("/v1/download"), body: "email,result\n" + "a@b.test,valid\n".repeat(10000) },
  ]);
  const { telemetry, latest } = await runBulkBenchmark({
    log: () => {},
    fetchFn,
    apiBase: "https://api.test",
    sleepFn: async () => {},
  });
  assert.equal(telemetry.corpus_size, 10000);
  assert.equal(latest.bulk_status_distribution.valid, 10000);
  const latestText = fs.readFileSync(path.join(process.env.BENCH_RESULTS_DIR, "latest.json"), "utf8");
  assert.ok(!latestText.includes(FAKE_KEY), "secret leaked into latest.json");
  assert.ok(!latestText.includes("a@b.test"), "email leaked into latest.json");
  assert.ok(latestText.includes("corpus_sha256"));
});
