// Live Kiro IDE version for the KiroIDE-<version> client identity.
// Kiro's client-version gate rejects a stale advertised IDE build with
// "This version of Kiro is no longer supported" (403/400 FEATURE_NOT_SUPPORTED),
// so a hardcoded version goes stale every week or two. We read Kiro's own update
// feed, cache it, and never advertise anything below the bundled fallback (nor
// below a version we already served, so a bad or old response cannot move back).
//
// Override: KIRO_IDE_VERSION env pins a version and disables the lookup.
//
// Rep invariant: `current` is null or a validated x.y.z version newer than
// KIRO_IDE_FALLBACK_VERSION; `nextCheckAt` is the earliest Date.now() at which a
// new lookup may start; `inflight` is null or the single shared lookup promise;
// `lastGateRecheckAt` is null or the Date.now() of the last version-gate driven
// recheck.

const METADATA_URL = "https://prod.download.desktop.kiro.dev/stable/metadata-linux-x64-stable.json";
const TTL_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 10 * 60 * 1000;
const GATE_RECHECK_MS = 10 * 60 * 1000;
const TIMEOUT_MS = 3000;
const VERSION_RE = /^\d+\.\d+\.\d+$/;

// Bundled floor: the stable release Kiro's feed published on 2026-12-29
// (`currentRelease: "1.7.76"`). A fetch keeps it current from here on.
export const KIRO_IDE_FALLBACK_VERSION = "1.7.76";

let current = null;
let nextCheckAt = 0;
let inflight = null;
let lastGateRecheckAt = null;

const pinned = typeof process !== "undefined" && VERSION_RE.test(process.env?.KIRO_IDE_VERSION || "")
  ? process.env.KIRO_IDE_VERSION
  : null;

function cmp(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

function nowOf(deps) {
  return typeof deps?.now === "function" ? deps.now() : Date.now();
}

function clockOf(now) {
  return typeof now === "function" ? now : Date.now;
}

export function getKiroIdeVersion() {
  if (pinned) return pinned;
  return current && cmp(current, KIRO_IDE_FALLBACK_VERSION) > 0 ? current : KIRO_IDE_FALLBACK_VERSION;
}

async function lookup(fetchImpl, now) {
  const nowFn = clockOf(now);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const impl = typeof fetchImpl === "function"
      ? fetchImpl
      : typeof globalThis !== "undefined" ? globalThis.fetch : undefined;
    if (typeof impl !== "function") throw new Error("no fetch available");
    const res = await impl(METADATA_URL, { signal: ctrl.signal, headers: { Accept: "application/json" } });
    if (!res?.ok) throw new Error(`kiro metadata ${res?.status}`);
    const version = (await res.json())?.currentRelease;
    if (!VERSION_RE.test(version || "")) throw new Error("bad currentRelease");
    if (cmp(version, KIRO_IDE_FALLBACK_VERSION) > 0 && (!current || cmp(version, current) > 0)) {
      current = version;
    }
    nextCheckAt = nowFn() + TTL_MS;
  } catch {
    nextCheckAt = nowFn() + RETRY_MS;
  } finally {
    clearTimeout(timer);
    inflight = null;
  }
}

// Shared poll path. Never throws; failures keep the last known version and
// reschedule via lookup()'s retry delay. A forced poll (version-gate recheck)
// ignores nextCheckAt but still shares any inflight lookup.
async function poll(fetchImpl, deps, force) {
  try {
    if (pinned) return getKiroIdeVersion();
    if (!force && nowOf(deps) < nextCheckAt) return getKiroIdeVersion();
    if (!inflight) inflight = lookup(fetchImpl, deps?.now);
    await inflight;
  } catch {
    // lookup() handles its own failures; guard against a throwing injected clock.
  }
  return getKiroIdeVersion();
}

export async function ensureKiroIdeVersion(fetchImpl, deps = {}) {
  return poll(fetchImpl, deps, false);
}

/**
 * True when an upstream error body is Kiro's client-version gate rejection.
 * Matches both the body wording and the machine reason code.
 */
export function isKiroVersionGateMessage(body) {
  const text = typeof body === "string" ? body.toLowerCase() : "";
  return text.includes("feature_not_supported") || text.includes("this version of kiro is no longer supported");
}

/**
 * Recheck the update feed right away after Kiro refused our IDE version, since
 * Kiro may have shipped a build since the last read; at most once per
 * GATE_RECHECK_MS so a burst of rejected requests cannot hammer the feed.
 * Returns whether `body` was a version-gate rejection.
 */
export function noteKiroVersionGate(body, log = null, deps = {}) {
  if (!isKiroVersionGateMessage(body)) return false;
  const at = nowOf(deps);
  if (lastGateRecheckAt != null && at - lastGateRecheckAt < GATE_RECHECK_MS) return true;
  lastGateRecheckAt = at;
  log?.warn?.("KIRO", `Kiro refused KiroIDE-${getKiroIdeVersion()} as too old; checking for a newer Kiro IDE`);
  const fetchImpl = typeof deps?.fetch === "function" ? deps.fetch : undefined;
  void poll(fetchImpl, deps, true);
  return true;
}

const IDENTITY_VERSION_RE = /KiroIDE-\d+(?:\.\d+)+/g;

/** True when any header value carries a KiroIDE-<version> identity. */
export function hasKiroIdentityHeader(headers) {
  if (!headers) return false;
  const values = headers instanceof Headers ? [...headers.values()] : Array.isArray(headers) ? headers.map((h) => h[1]) : Object.values(headers);
  return values.some((v) => typeof v === "string" && /KiroIDE-\d/.test(v));
}

/** Rewrite KiroIDE-<version> in header values to the live version (object or Headers). */
export function applyKiroIdeVersion(headers) {
  if (!headers) return headers;
  const v = getKiroIdeVersion();
  const fix = (val) => (typeof val === "string" ? val.replace(IDENTITY_VERSION_RE, `KiroIDE-${v}`) : val);
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    const out = new Headers(headers);
    for (const [k, val] of headers.entries()) out.set(k, fix(val));
    return out;
  }
  if (Array.isArray(headers)) return headers.map(([k, val]) => [k, fix(val)]);
  const out = {};
  for (const [k, val] of Object.entries(headers)) out[k] = fix(val);
  return out;
}
