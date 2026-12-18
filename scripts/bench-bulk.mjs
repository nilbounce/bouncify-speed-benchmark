#!/usr/bin/env node
/**
 * scripts/bench-bulk.mjs — Track 1: Bulk API benchmark (10,000 emails).
 *
 * Flow (matches the public Bouncify API):
 *   1. POST {API_BASE}/v1/bulk?apikey=$KEY&auto_verify=true   (multipart corpus-10k.csv)
 *   2. GET  {API_BASE}/v1/bulk/{job_id}?apikey=$KEY            (poll every 2s until completed)
 *   3. POST {API_BASE}/v1/download (jobId, apikey)             (fetch the result file)
 *
 * Records exact wall-clock timestamps for every phase, total elapsed seconds and
 * emails/minute throughput, plus the aggregate result-status distribution from the
 * downloaded file (counts only — individual addresses are NEVER written anywhere).
 *
 * Output (all sanitized):
 *   results/run-<ts>/bulk.json   raw run telemetry (sanitized)
 *   results/latest.json          merged machine-readable summary (committed)
 *
 * Env: BOUNCIFY_API_KEY (required), BOUNCIFY_API_BASE (optional),
 *      BENCH_RUNNER_REGION (optional label, e.g. "aws-eu-west-1"), BENCH_POLL_INTERVAL_MS.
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
  FETCH_TIMEOUT_MS,
} from "./lib/common.mjs";
import { sha256 } from "./generate-corpus.mjs";

const CORPUS = path.join(ROOT, "corpus-10k.csv");
const POLL_INTERVAL_MS = Number(process.env.BENCH_POLL_INTERVAL_MS || 2000);
const MAX_WAIT_MS = Number(process.env.BENCH_MAX_WAIT_MS || 90 * 60 * 1000); // 90 min guard

export function nowIso() {
  return new Date().toISOString();
}

/** Pure: extract job_id from an upload response body. */
export function extractJobId(parsed) {
  return parsed.job_id || parsed.jobId || parsed.data?.job_id || null;
}

/**
 * Pure: aggregate a downloaded CSV (string) into { rows, distribution }.
 * The result column is detected from the header; rows are counted then discarded —
 * nothing per-address is returned or persisted.
 */
export function aggregateResultCsv(text) {
  const distribution = {};
  let rows = 0;
  let resultColumnIdx = -1;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const cols = line.split(",");
    if (resultColumnIdx === -1) {
      resultColumnIdx = cols.findIndex((c) => /result|status/i.test(c));
      if (resultColumnIdx === -1) resultColumnIdx = cols.length - 1;
      continue;
    }
    rows += 1;
    const v = (cols[resultColumnIdx] || "unknown").trim().toLowerCase();
    distribution[v] = (distribution[v] || 0) + 1;
  }
  return { rows, distribution };
}

/** POST the corpus as multipart. `fetchFn` injectable for tests. */
export async function uploadCorpus(key, csvBuffer, { apiBase = API_BASE, fetchFn = fetch, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const boundary = `----bench${Date.now()}bench`;
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="corpus-10k.csv"\r\n` +
        `Content-Type: text/csv\r\n\r\n`
    ),
    csvBuffer,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await fetchFn(`${apiBase}/v1/bulk?apikey=${encodeURIComponent(key)}&auto_verify=true`, {
    method: "POST",
    headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`bulk upload failed: HTTP ${res.status} ${text.slice(0, 300)}`);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`bulk upload returned non-JSON: ${text.slice(0, 300)}`);
  }
  const jobId = extractJobId(parsed);
  if (!jobId) throw new Error(`no job_id in upload response: ${text.slice(0, 300)}`);
  return { jobId };
}

/** Poll until completed/failed. `fetchFn` injectable for tests. */
export async function pollUntilCompleted(key, jobId, { apiBase = API_BASE, fetchFn = fetch, intervalMs = POLL_INTERVAL_MS, maxWaitMs = MAX_WAIT_MS, onPoll = () => {}, sleepFn = sleep, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const startMs = Date.now();
  for (;;) {
    await sleepFn(intervalMs);
    if (Date.now() - startMs > maxWaitMs) {
      throw new Error(`bulk job did not complete within maxWaitMs=${maxWaitMs}`);
    }
    const res = await fetchFn(`${apiBase}/v1/bulk/${encodeURIComponent(jobId)}?apikey=${encodeURIComponent(key)}`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (res.status === 429) {
      onPoll("429 backoff");
      continue;
    }
    if (!res.ok) throw new Error(`poll failed: HTTP ${res.status} ${text.slice(0, 300)}`);
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`poll returned non-JSON: ${text.slice(0, 300)}`);
    }
    const status = parsed.status || parsed.data?.status || "unknown";
    onPoll(status);
    if (status === "completed") return { pollElapsedMs: Date.now() - startMs };
    if (status === "failed" || status === "error") {
      throw new Error(`bulk job ended in status=${status}`);
    }
  }
}

/** Fetch + aggregate the result file. The file content never touches disk. */
export async function downloadAndAggregate(key, jobId, { apiBase = API_BASE, fetchFn = fetch, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const res = await fetchFn(`${apiBase}/v1/download?jobId=${encodeURIComponent(jobId)}&apikey=${encodeURIComponent(key)}`, {
    method: "POST",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status} ${text.slice(0, 300)}`);
  return aggregateResultCsv(text);
}

export async function runBulkBenchmark({ log = console.log, fetchFn = fetch, apiBase = API_BASE, sleepFn = sleep } = {}) {
  const key = requireApiKey();
  if (!fs.existsSync(CORPUS)) {
    console.error("ERROR: corpus-10k.csv missing — run `npm run generate` first.");
    process.exit(2);
  }
  const csvBuf = fs.readFileSync(CORPUS);
  const corpusSha256 = sha256(csvBuf);

  log(`[bulk] uploading ${csvBuf.length} bytes …`);
  const tUploadStart = nowIso();
  const t0 = Date.now();
  const up = await uploadCorpus(key, csvBuf, { fetchFn, apiBase });
  const tUploadAck = nowIso();
  const uploadAckMs = Date.now() - t0;
  log(`[bulk] job accepted (upload ack ${uploadAckMs} ms)`);

  const poll = await pollUntilCompleted(key, up.jobId, { onPoll: (s) => log(`[bulk] ${s}`), fetchFn, apiBase, sleepFn });
  const tCompleted = nowIso();

  log(`[bulk] downloading results …`);
  const tDownloadStart = nowIso();
  const agg = await downloadAndAggregate(key, up.jobId, { fetchFn, apiBase });
  const tDownloadDone = nowIso();

  const totalSec = Math.round((Date.parse(tDownloadDone) - Date.parse(tUploadStart)) / 100) / 10;
  const emailsPerMin = Math.round((10000 / totalSec) * 60);

  const telemetry = {
    run_timestamp_utc: nowIso(),
    track: "bulk",
    runner_region: runnerRegion(),
    api_base_host: new URL(API_BASE).host,
    corpus_sha256: corpusSha256,
    corpus_size: 10000,
    poll_interval_ms: POLL_INTERVAL_MS,
    t_upload_start: tUploadStart,
    t_upload_ack: tUploadAck,
    t_completed: tCompleted,
    t_download_done: tDownloadDone,
    upload_ack_ms: uploadAckMs,
    poll_wait_ms: poll.pollElapsedMs,
    download_ms: Date.parse(tDownloadDone) - Date.parse(tDownloadStart),
    total_duration_sec: totalSec,
    emails_per_min: emailsPerMin,
    rows_in_result_file: agg.rows,
    bulk_status_distribution: agg.distribution,
    command: "npm run generate && BOUNCIFY_API_KEY=*** node scripts/bench-bulk.mjs",
    tool_versions: toolVersions(),
  };
  writeRunArtifact("bulk.json", telemetry, [key]);
  const latest = mergeLatest(telemetry, [key]);
  log(`[bulk] DONE total=${totalSec}s throughput=${emailsPerMin}/min`);
  return { telemetry, latest };
}

// CLI entry
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runBulkBenchmark().catch((err) => {
    console.error(`[bulk] FAILED: ${err.message}`);
    process.exit(1);
  });
}
