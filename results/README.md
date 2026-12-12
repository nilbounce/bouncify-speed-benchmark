# results/ — sanitized benchmark telemetry

`latest.json` (machine-readable summary of the most recent committed run) lands here
after a real benchmark execution. Until then this directory is intentionally empty —
this project never commits placeholder or invented numbers.

Every file written here passes the in-code sanitizer (`scripts/lib/common.mjs`):
- no `BOUNCIFY_API_KEY` material,
- no job identifiers,
- no individual email addresses (only aggregate status counts).

Schema of `latest.json` after a bulk + single run: `run_timestamp_utc`, `runner_region`,
`corpus_sha256`, `corpus_size`, `bulk_duration_sec`, `bulk_emails_per_min`,
`bulk_status_distribution`, `single_p50_ms`, `single_p95_ms`, `single_p99_ms`,
`http_status_breakdown`, `command`, `tool_versions`, `last_updated_utc`.
