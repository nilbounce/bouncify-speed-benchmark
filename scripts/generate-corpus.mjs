#!/usr/bin/env node
/**
 * scripts/generate-corpus.mjs — Deterministic zero-PII 10,000-email benchmark corpus.
 *
 * Generates `corpus-10k.csv` (columns: email,class) from a fixed seed (20261209).
 * Same seed ⇒ byte-identical output. No real customer data, no third-party private
 * inboxes: syntax-valid addresses live only on
 *   - BOUNCIFY-CONTROLLED / sinkhole test domains (env BENCH_TEST_DOMAINS, comma separated), or
 *   - IANA-reserved RFC 2606 TLDs (.test / .example / .invalid) that can never route mail;
 *     `nxdomain` uses `.invalid`/`.test` on purpose, `disposable` uses well-known public
 *     disposable-domain list entries (public open lists).
 *
 * Classes (expected verification outcome):
 *   valid         — deliverable-syntax address on a controlled/sinkhole test domain
 *   role          — role-prefix pattern (info@, support@, …) on a controlled/sinkhole domain
 *   disposable    — address on a publicly documented disposable domain
 *   nxdomain      — valid syntax, domain guaranteed not to resolve (RFC 2606 .invalid/.test)
 *   syntax_invalid— deliberately malformed per RFC 5322
 *
 * Usage:  npm run generate            (writes corpus-10k.csv + corpus-10k.csv.sha256)
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

export const SEED = 20261209;
export const TOTAL = 10000;
export const CLASS_COUNTS = {
  valid: 4200,
  role: 1200,
  disposable: 1400,
  nxdomain: 2400,
  syntax_invalid: 800,
};

/** Deterministic PRNG (mulberry32) — same seed, same sequence, every platform. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Bouncify-controlled / sinkhole test domains used for `valid` + `role` classes.
 * Override with BENCH_TEST_DOMAINS="d1.test,d2.example" if you own your own sinkholes.
 * Defaults are RFC 2606 reserved names — they can never receive mail from anyone.
 */
export function sinkholeDomains(env = process.env.BENCH_TEST_DOMAINS) {
  if (env && env.trim()) {
    const custom = env
      .split(",")
      .map((d) => d.trim().toLowerCase())
      .filter(Boolean);
    if (custom.length > 0) return custom;
  }
  return ["bench-sinkhole.test", "bench-sinkhole.example", "bench-valid.test"];
}

/** Well-known entries from public open disposable-domain lists. */
export const DISPOSABLE_DOMAINS = [
  "mailinator.com",
  "guerrillamail.com",
  "10minutemail.com",
  "temp-mail.org",
  "yopmail.com",
  "trashmail.com",
  "sharklasers.com",
  "getnada.com",
  "dispostable.com",
  "maildrop.cc",
  "throwawaymail.com",
  "mailcatch.com",
];

/** RFC 2606 reserved TLDs — guaranteed NXDOMAIN in any resolver that honours the RFC. */
export const NXDOMAIN_SUFFIXES = [".invalid", ".test"];

// Generic synthetic word lists (not derived from any real person's identity).
const ADJECTIVES = [
  "swift", "amber", "quiet", "brisk", "cobalt", "ivory", "lunar", "crisp",
  "golden", "velvet", "rapid", "sober", "north", "polar", "delta", "zesty",
  "mellow", "vivid", "stark", "prime",
];
const NOUNS = [
  "harbor", "meadow", "quartz", "vector", "pixel", "cascade", "summit",
  "ember", "falcon", "willow", "granite", "marble", "cinder", "ripple",
  "beacon", "canyon", "lantern", "orchid", "pegasus", "cobble",
];
export const ROLE_PREFIXES = [
  "info", "support", "noreply", "admin", "contact", "sales", "help",
  "billing", "team", "office",
];

function localPart(rand) {
  const adj = ADJECTIVES[Math.floor(rand() * ADJECTIVES.length)];
  const noun = NOUNS[Math.floor(rand() * NOUNS.length)];
  const num = String(Math.floor(rand() * 9000) + 1000);
  const style = Math.floor(rand() * 3);
  if (style === 0) return `${adj}.${noun}${num}`;
  if (style === 1) return `${adj}${noun}${num}`;
  return `${adj}-${noun}-${num}`;
}

function nxDomains(rand) {
  const base = NOUNS[Math.floor(rand() * NOUNS.length)];
  const num = Math.floor(rand() * 900) + 100;
  const suffix = NXDOMAIN_SUFFIXES[Math.floor(rand() * NXDOMAIN_SUFFIXES.length)];
  return `bench-${base}${num}${suffix}`;
}

/** Deliberately malformed RFC 5322 patterns — each generation is deterministic per index. */
function syntaxInvalid(rand, i) {
  const good = `${localPart(rand)}@${sinkholeDomainsSafe(rand)}`;
  const variants = [
    good.replace("@", ""),            // no @ at all
    good.replace("@", "@@"),          // double @
    `@${good}`,                       // empty local part
    `${good.replace(/@.*$/, "@")}`,   // empty domain
    `"${good}`,                       // unbalanced quote
    ` ${good}`,                       // leading space
    `${good}.`,                       // trailing dot domain
  ];
  return variants[i % variants.length];
}

let cachedSinkholes = null;
function sinkholeDomainsSafe(rand) {
  if (!cachedSinkholes) cachedSinkholes = sinkholeDomains();
  return cachedSinkholes[Math.floor(rand() * cachedSinkholes.length)];
}

/**
 * Generate all rows. Exported for unit tests (no filesystem access in tests).
 * @returns {{email: string, klass: string}[]}
 */
export function generateRows({
  seed = SEED,
  total = TOTAL,
  counts = CLASS_COUNTS,
} = {}) {
  const rand = mulberry32(seed);
  const sink = sinkholeDomains();
  const rows = [];
  const sum = Object.values(counts).reduce((a, b) => a + b, 0);
  if (sum !== total) {
    throw new Error(`class counts sum to ${sum}, expected ${total}`);
  }

  let si = 0;
  const push = (email, klass) => rows.push({ email, klass });

  for (let i = 0; i < counts.valid; i++) {
    push(`${localPart(rand)}@${sink[Math.floor(rand() * sink.length)]}`, "valid");
  }
  for (let i = 0; i < counts.role; i++) {
    const prefix = ROLE_PREFIXES[Math.floor(rand() * ROLE_PREFIXES.length)];
    push(`${prefix}${Math.floor(rand() * 90) + 10}@${sink[Math.floor(rand() * sink.length)]}`, "role");
  }
  for (let i = 0; i < counts.disposable; i++) {
    push(`${localPart(rand)}@${DISPOSABLE_DOMAINS[Math.floor(rand() * DISPOSABLE_DOMAINS.length)]}`, "disposable");
  }
  for (let i = 0; i < counts.nxdomain; i++) {
    push(`${localPart(rand)}@${nxDomains(rand)}`, "nxdomain");
  }
  for (let i = 0; i < counts.syntax_invalid; i++) {
    push(syntaxInvalid(rand, si++), "syntax_invalid");
  }

  return rows;
}

export function toCsv(rows) {
  const lines = ["email,class"];
  for (const { email, klass } of rows) {
    const safeEmail = email.includes('"') ? email.replace(/"/g, '""') : email;
    lines.push(`${safeEmail},${klass}`);
  }
  return lines.join("\n") + "\n";
}

export function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

export function main() {
  const rows = generateRows();
  const csv = toCsv(rows);
  const out = path.join(ROOT, "corpus-10k.csv");
  fs.writeFileSync(out, csv, "utf8");
  const hash = sha256(Buffer.from(csv, "utf8"));
  fs.writeFileSync(path.join(ROOT, "corpus-10k.csv.sha256"), `${hash}  corpus-10k.csv\n`, "utf8");
  const byClass = {};
  for (const r of rows) byClass[r.klass] = (byClass[r.klass] || 0) + 1;
  console.log(`corpus-10k.csv written: ${rows.length} rows`);
  console.log(`seed=${SEED}`);
  console.log(`sha256=${hash}`);
  console.log(`distribution=${JSON.stringify(byClass)}`);
}

// CLI entry (imported modules and tests never hit this branch)
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main();
}
