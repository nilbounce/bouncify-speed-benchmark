/**
 * scripts/lib/common.mjs — shared helpers for the benchmark scripts.
 *
 * HARD RULES enforced here:
 *  - The API key is NEVER echoed, logged, or written to any results file.
 *  - No individual email address is ever persisted to results/ — only aggregate counts.
 *  - Everything in results/ must pass `assertSanitized()` before hitting disk.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, "..", "..");
export const RESULTS_DIR = process.env.BENCH_RESULTS_DIR
  ? path.resolve(process.env.BENCH_RESULTS_DIR)
  : path.join(ROOT, "results");

export const API_BASE = process.env.BOUNCIFY_API_BASE || "https://api.bouncify.io";

export function requireApiKey() {
  // Two delivery channels, both kept out of argv and out of any persisted file:
  //  - BOUNCIFY_API_KEY           — env var (exported by the operator's shell)
  //  - BOUNCIFY_API_KEY_FILE      — path to a 600-mode file containing just the key
  const key = process.env.BOUNCIFY_API_KEY || readKeyFile(process.env.BOUNCIFY_API_KEY_FILE);
  if (!key || key.trim().length < 8) {
    console.error(
      "ERROR: set BOUNCIFY_API_KEY (env) or BOUNCIFY_API_KEY_FILE (path to a file containing only the key) — never pass it as a CLI arg, argv is visible in `ps`."
    );
    process.exit(2);
  }
  return key.trim();
}

function readKeyFile(p) {
  if (!p) return undefined;
  try {
    return fs.readFileSync(p, "utf8").trim();
  } catch {
    console.error(`ERROR: BOUNCIFY_API_KEY_FILE is set but unreadable: ${p}`);
    process.exit(2);
  }
}

/** Redact a secret + any accidental full email addresses from an object before persisting. */
export function sanitize(obj, secrets = []) {
  const emailRe = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
  const walk = (v, k) => {
    if (typeof v === "string") {
      let s = v;
      for (const secret of secrets) {
        if (secret && secret.length >= 8) s = s.split(secret).join("***REDACTED***");
      }
      // Any stray email address (there should be none) is replaced by a count-neutral stub.
      s = s.replace(emailRe, "[email-redacted]");
      return s;
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, k));
    if (v && typeof v === "object") {
      const out = {};
      for (const [kk, vv] of Object.entries(v)) {
        let key = kk;
        for (const secret of secrets) {
          if (secret && kk.includes(secret)) key = key.split(secret).join("***");
        }
        out[key] = walk(vv, key);
      }
      return out;
    }
    return v;
  };
  return walk(obj);
}

/** Defense-in-depth: scan the serialized JSON for secrets / email-shaped strings; throw if found. */
export function assertSanitized(jsonText, secrets = []) {
  const emailRe = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
  for (const secret of secrets) {
    if (secret && secret.length >= 8 && jsonText.includes(secret)) {
      throw new Error("SANITIZER FAILURE: API key material found in output — refusing to write.");
    }
  }
  // Whitelisted class tokens contain no @; a match here means a real address leaked.
  const m = jsonText.match(emailRe);
  if (m) {
    throw new Error("SANITIZER FAILURE: email-shaped string found in output — refusing to write.");
  }
}

export function writeSanitizedJson(fileName, data, secrets = []) {
  const sanitized = sanitize(data, secrets);
  const text = JSON.stringify(sanitized, null, 2) + "\n";
  assertSanitized(text, secrets);
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const out = path.join(RESULTS_DIR, fileName);
  fs.writeFileSync(out, text, "utf8");
  console.log(`wrote ${path.relative(ROOT, out)}`);
  return out;
}

export function writeRunArtifact(fileName, data, secrets = []) {
  const runDir = path.join(RESULTS_DIR, `run-${data.run_timestamp_utc.replace(/[:.]/g, "-")}`);
  const sanitized = sanitize(data, secrets);
  const text = JSON.stringify(sanitized, null, 2) + "\n";
  assertSanitized(text, secrets);
  fs.mkdirSync(runDir, { recursive: true });
  const out = path.join(runDir, fileName);
  fs.writeFileSync(out, text, "utf8");
  console.log(`wrote ${path.relative(ROOT, out)}`);
  return out;
}

/** Linear-interpolated percentile of a numeric array (ms). */
export function percentile(sorted, p) {
  if (!sorted.length) return null;
  if (sorted.length === 1) return sorted[0];
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

export function latencyStats(samples) {
  const sorted = [...samples].filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  return {
    n: sorted.length,
    min_ms: sorted.length ? Math.round(sorted[0]) : null,
    p50_ms: sorted.length ? Math.round(percentile(sorted, 50)) : null,
    p95_ms: sorted.length ? Math.round(percentile(sorted, 95)) : null,
    p99_ms: sorted.length ? Math.round(percentile(sorted, 99)) : null,
    max_ms: sorted.length ? Math.round(sorted[sorted.length - 1]) : null,
  };
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Default per-request guard so a hung TCP connection becomes a recorded error, not a stalled run. */
export const FETCH_TIMEOUT_MS = Number(process.env.BENCH_FETCH_TIMEOUT_MS || 30000);

/** Env-parsed runner region tag (no IP / hostname / account data). */
export function runnerRegion() {
  return process.env.BENCH_RUNNER_REGION || "undisclosed";
}

export function toolVersions() {
  return {
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
  };
}

/** Read results/latest.json if present (else {}). */
export function readLatest() {
  const p = path.join(RESULTS_DIR, "latest.json");
  if (!fs.existsSync(p)) return {};
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

/** Merge a track's telemetry into results/latest.json (sanitized before write). */
export function mergeLatest(telemetry, secrets = []) {
  const latest = readLatest();
  const merged = { ...latest, ...telemetry, last_updated_utc: new Date().toISOString() };
  writeSanitizedJson("latest.json", merged, secrets);
  return merged;
}
