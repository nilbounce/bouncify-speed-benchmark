#!/usr/bin/env node
/**
 * scripts/bench-single.mjs — Track 2: single-email verification latency benchmark.
 *
 * Runs N sequential GET /v1/verify?apikey=$KEY&email=… calls (defaults N=200) plus a
 * concurrent batch at concurrency=5 (documented public rate limits: 120 req/min per
 * IP and 150 req/min per key are respected by pacing — a fixed >=600 ms inter-request
 * gap on the concurrent batch keeps c=5 inside 120 req/min).
 *
 * Computes p50/p95/p99/min/max latency in ms and the HTTP status breakdown
 * (200 / 429 / other-errors). Addresses come from the zero-PII corpus.
 *
 * Output (sanitized): results/run-<ts>/single.json + results/latest.json merge.
 *
 * Env: BOUNCIFY_API_KEY (required), BENCH_SINGLE_N (default 200),
 *      BENCH_RUNNER_REGION, BENCH_MIN_GAP_MS (default 600).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  API_BASE,
  ROOT,
  requireApiKey,
  writeRunArtifact,
  mergeLatest,
  sleep,
  runnerRegion,
  toolVersions,
  latencyStats,
  FETCH_TIMEOUT_MS,
} from "./lib/common.mjs";

const CORPUS = path.join(ROOT, "corpus-10k.csv");

export function pickVerifySample(csvText, n) {
  const lines = csvText.split(/\r?\n/);
  const sample = [];
  for (let i = 1; i < lines.length && sample.length < n; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const [email, klass] = line.split(",");
    if (klass === "valid" || klass === "role") sample.push(email);
  }
  return sample;
}

export async function verifyOnce(key, email, { apiBase = API_BASE, fetchFn = fetch, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const t0 = performance.now();
  try {
    const res = await fetchFn(`${apiBase}/v1/verify?apikey=${encodeURIComponent(key)}&email=${encodeURIComponent(email)}`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    const ms = performance.now() - t0;
    let status = res.status;
    if (res.status === 200) {
      await res.text(); // drain body (result parsed but not persisted per-address)
    } else {
      await res.text(); // drain error body
    }
    return { ok: res.ok, status, ms };
  } catch (err) {
    return { ok: false, status: 0, ms: performance.now() - t0, error: String(err && err.message || err) };
  }
}

export async function runSingleBenchmark({ log = console.log, n = Number(process.env.BENCH_SINGLE_N || 200), concurrency = 5, minGapMs = Number(process.env.BENCH_MIN_GAP_MS || 600), fetchFn = fetch, apiBase = API_BASE } = {}) {
  const key = requireApiKey();
  if (!fs.existsSync(CORPUS)) {
    console.error("ERROR: corpus-10k.csv missing — run `npm run generate` first.");
    process.exit(2);
  }
  const sample = pickVerifySample(fs.readFileSync(CORPUS, "utf8"), n);
  if (sample.length < n) {
    console.error(`ERROR: corpus has only ${sample.length} verifyable-syntax rows, need ${n}`);
    process.exit(2);
  }

  // Phase 1 — sequential
  const sequential = [];
  const statusCounts = {};
  log(`[single] sequential phase: ${n} calls …`);
  const seqStart = Date.now();
  for (let i = 0; i < n; i++) {
    const r = await verifyOnce(key, sample[i % sample.length], { fetchFn, apiBase });
    sequential.push(r.ms);
    statusCounts[r.status] = (statusCounts[r.status] || 0) + 1;
    if (r.status === 429) await sleep(minGapMs); // back off on rate limit
  }
  const seqElapsedMs = Date.now() - seqStart;

  // Phase 2 — concurrent (c=5), paced to stay inside documented rate limits
  const concurrent = [];
  log(`[single] concurrent phase: ${n} calls @ c=${concurrency} (paced ≥${minGapMs} ms) …`);
  const conStart = Date.now();
  let idx = 0;
  let inflight = 0;
  const workers = Array.from({ length: Math.min(concurrency, n) }, async () => {
    for (;;) {
      const my = idx++;
      if (my >= n) return;
      while (inflight >= concurrency) await sleep(10);
      inflight++;
      const r = await verifyOnce(key, sample[my % sample.length], { fetchFn, apiBase });
      concurrent.push(r.ms);
      statusCounts[r.status] = (statusCounts[r.status] || 0) + 1;
      inflight--;
      await sleep(minGapMs);
    }
  });
  await Promise.all(workers);
  const conElapsedMs = Date.now() - conStart;

  const all = [...sequential, ...concurrent];
  const stats = latencyStats(all);
  const seqStats = latencyStats(sequential);
  const conStats = latencyStats(concurrent);

  const telemetry = {
    run_timestamp_utc: new Date().toISOString(),
    track: "single",
    runner_region: runnerRegion(),
    api_base_host: new URL(API_BASE).host,
    corpus_sha256: null, // filled by bulk track; single track notes corpus reuse
    corpus_size: 10000,
    single_n: n,
    single_concurrency: concurrency,
    single_min_gap_ms: minGapMs,
    single_sequential: { elapsed_ms: seqElapsedMs, ...seqStats },
    single_concurrent: { elapsed_ms: conElapsedMs, ...conStats },
    single_p50_ms: stats.p50_ms,
    single_p95_ms: stats.p95_ms,
    single_p99_ms: stats.p99_ms,
    single_min_ms: stats.min_ms,
    single_max_ms: stats.max_ms,
    http_status_breakdown: statusCounts,
    command: "npm run generate && BOUNCIFY_API_KEY=*** node scripts/bench-single.mjs",
    tool_versions: toolVersions(),
  };
  writeRunArtifact("single.json", telemetry, [key]);
  const latest = mergeLatest(telemetry, [key]);
  log(`[single] DONE p50=${stats.p50_ms}ms p95=${stats.p95_ms}ms p99=${stats.p99_ms}ms`);
  return { telemetry, latest };
}

// CLI entry
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runSingleBenchmark().catch((err) => {
    console.error(`[single] FAILED: ${err.message}`);
    process.exit(1);
  });
}
