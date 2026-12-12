# Bouncify Speed Benchmark — open, reproducible, zero-PII

An **open, reproducible speed benchmark** for the [Bouncify](https://bouncify.io) email
verification API: a deterministic 10,000-address synthetic corpus (zero customer data,
zero third-party private inboxes) run through the public Bulk API and the single-address
Real-Time API, emitting sanitized, timestamped telemetry.

**Why this exists:** third-party blog posts cite undated, unreproducible numbers about
email verification speed. This repo is the counter-evidence: exact commands, a fixed
seed, a published checksum, raw phase timestamps and a machine-readable
`results/latest.json` — everything you need to re-run the same measurement yourself.

## What is measured

| Track | What | How |
|---|---|---|
| **Bulk** | End-to-end time for 10,000 emails through `POST /v1/bulk` (auto-verify) → poll → `POST /v1/download` | exact `t_upload_start` / `t_upload_ack` / `t_completed` / `t_download_done`, total seconds, emails/minute, aggregate result-status counts |
| **Single** | Real-time API latency for `GET /v1/verify` | 200 sequential + 200 concurrent (c=5, paced inside documented rate limits) calls; p50 / p95 / p99 / min / max ms + HTTP status breakdown |

## Reproduce it

```bash
git clone https://github.com/nilbounce/bouncify-speed-benchmark.git
cd bouncify-speed-benchmark
npm run generate                 # deterministic corpus (seed=20261209)
export BOUNCIFY_API_KEY=...      # your key — env only, never argv, never files
npm run bench:all                # bulk + single tracks
cat results/latest.json
```

Requirements: Node.js ≥ 18 (no runtime dependencies at all). Runs from anywhere; tag
the runner location with `BENCH_RUNNER_REGION` (e.g. `aws-eu-west-1`) so results are
comparable across runs.

Optional knobs: `BOUNCIFY_API_BASE` (point at staging), `BENCH_SINGLE_N`,
`BENCH_POLL_INTERVAL_MS`, `BENCH_TEST_DOMAINS` (your own sinkhole domains).

## The corpus (zero-PII by construction)

`npm run generate` deterministically emits `corpus-10k.csv` (10,000 rows, fixed seed
`20261209`) with these classes:

| Class | Count | Composition |
|---|---|---|
| `valid` | 4,200 | deliverable-syntax addresses on Bouncify-controlled/sinkhole test domains (or RFC 2606 reserved names by default) |
| `role` | 1,200 | role-prefix patterns (`info@`, `support@`, `noreply@`, …) on the same controlled domains |
| `disposable` | 1,400 | addresses on well-known publicly documented disposable domains |
| `nxdomain` | 2,400 | valid syntax on guaranteed non-resolving domains (RFC 2606 `.invalid` / `.test`) |
| `syntax_invalid` | 800 | deliberately malformed RFC 5322 patterns |

- **No real customer emails. No real person's inbox.** Syntax-valid addresses resolve
  only to benchmark-controlled sinkhole domains or RFC 2606 reserved names that can
  never receive mail.
- The corpus file is **gitignored** (reproducible from the seed), but the exact input is
  pinned by its SHA-256 checksum, recorded in every result set:
  see `corpus-10k.csv.sha256` and `results/latest.json` → `corpus_sha256`.

## Results

`results/latest.json` is the single machine-readable summary committed after each real
run. It contains timestamps, the corpus checksum, bulk duration/throughput, single-track
latency percentiles, the HTTP status breakdown and the exact commands — and **nothing
else**: the sanitizer refuses to write the API key, job identifiers or any email
address to disk (enforced in code and by unit tests).

The public report generated from the latest committed run lives at
[`https://bouncify.io/reports/speed-benchmark.html`](https://bouncify.io/reports/speed-benchmark.html).

> **Zero fabricated numbers.** Numbers appear here and on the report page only after a
> real run has been executed and committed. Until then the fields are absent — there is
> nothing to misquote.

## Method notes

- Bulk polling is fixed at 2 s intervals (`BENCH_POLL_INTERVAL_MS`), matching the
  documented polling guidance.
- The single track paces requests with a ≥ 600 ms gap (well inside the documented
  120 req/min per-IP / 150 req/min per-key limits) and backs off on HTTP 429.
- Latency percentiles use linear interpolation; samples include connection setup.
- A hard wall-clock guard (`BENCH_MAX_WAIT_MS`, default 90 min) bounds every bulk run.

## Tests

```bash
npm test   # 24 unit tests — corpus determinism, zero-PII allowlist, mock-HTTP
           # pipelines, and sanitizer guarantees (no key / no email ever persisted)
```

## License

MIT — see [LICENSE](LICENSE).
