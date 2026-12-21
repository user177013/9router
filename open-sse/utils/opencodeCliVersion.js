// Live OpenCode CLI version for the free-lane v2 User-Agent.
// Upstream may gate the free tier on a minimum CLI version, so a hardcoded
// version goes stale. GitHub Releases is the only working machine-readable
// source for the UA version: npm `opencode-ai` has no 2.x release, and the
// branch package.json version is unrelated to the UA version. We poll it,
// cache it, and never go below the bundled fallback, so a failed lookup
// (including offline first boot) serves the floor instead of erroring.
//
// Override: OPENCODE_CLI_VERSION env pins a version and disables the lookup.
//
// Rep invariant: `current` is null or a validated major>=2 version string;
// `nextCheckAt` is the earliest deps.now() at which a new lookup may start;
// `inflight` is null or the single shared lookup promise; `failureCount`
// counts consecutive failed polls and resets on any successful poll;
// `lastCheckedAt` is null until the first lookup settles, then its deps.now().

const RELEASES_URL = "https://api.github.com/repos/anomalyco/opencode/releases/latest";
const TTL_MS = 12 * 60 * 60 * 1000;
const SUCCESS_JITTER_MS = 60 * 60 * 1000;
const BACKOFF_BASE_MS = 10 * 60 * 1000;
const BACKOFF_MAX_MS = 2 * 60 * 60 * 1000;
const FAILURE_JITTER_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 3000;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/;

// Floor matches the 2.6.4 baseline verified against the free tier; the poller
// still tracks GitHub Releases (live latest 2026-12-21: v2.6.6) so it survives
// CLI distribution changes where the npm updater endpoint may not.
export const OPENCODE_CLI_FALLBACK_VERSION = "2.6.4";

let current = null;
let nextCheckAt = 0;
let inflight = null;
let failureCount = 0;
let lastCheckedAt = null;

const pinned = typeof process !== "undefined" && VERSION_RE.test(process.env?.OPENCODE_CLI_VERSION || "")
  ? process.env.OPENCODE_CLI_VERSION
  : null;

function cmp(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

function jitter(random, maxMs) {
  const value = random();
  return Number.isFinite(value) ? Math.min(Math.max(value, 0), 1) * maxMs : 0;
}

export function getOpencodeCliVersion() {
  if (pinned) return pinned;
  return current && cmp(current, OPENCODE_CLI_FALLBACK_VERSION) > 0 ? current : OPENCODE_CLI_FALLBACK_VERSION;
}

/**
 * Snapshot of the poller state for display (provider screen). Never triggers
 * a lookup. `source` is "pinned" (env override), "live" (a polled version
 * above the floor is being served), or "fallback" (the bundled floor).
 */
export function getOpencodeCliVersionState() {
  const live = !pinned && current && cmp(current, OPENCODE_CLI_FALLBACK_VERSION) > 0;
  return {
    version: getOpencodeCliVersion(),
    pinned: !!pinned,
    pinnedVersion: pinned,
    fallbackVersion: OPENCODE_CLI_FALLBACK_VERSION,
    liveVersion: current,
    source: pinned ? "pinned" : live ? "live" : "fallback",
    checking: inflight !== null,
    lastCheckedAt: lastCheckedAt ? new Date(lastCheckedAt).toISOString() : null,
    nextCheckAt: nextCheckAt ? new Date(nextCheckAt).toISOString() : null,
    failureCount,
  };
}

export function buildOpencodeUa() {
  return `opencode/latest/${getOpencodeCliVersion()}/cli`;
}

/** True when `ua` is already an OpenCode 2.x CLI User-Agent shape. */
export function hasValidOpencodeVersion(ua) {
  const m = String(ua || "").match(/^opencode\/[a-z0-9-]+\/(\d+)\.\d+\.\d+\/[a-z0-9-]+$/i);
  return !!m && parseInt(m[1], 10) >= 2;
}

async function lookup(fetchImpl, now, random) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    if (typeof fetchImpl !== "function") throw new Error("no fetch available");
    const res = await fetchImpl(RELEASES_URL, {
      signal: ctrl.signal,
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": buildOpencodeUa(),
      },
    });
    if (!res?.ok) throw new Error(`github releases ${res?.status}`);
    const tag = (await res.json())?.tag_name;
    const match = typeof tag === "string" ? tag.match(TAG_RE) : null;
    if (!match || Number(match[1]) < 2) throw new Error("bad tag");
    current = `${match[1]}.${match[2]}.${match[3]}`;
    failureCount = 0;
    // A valid tag older than the floor is still a successful poll: keep
    // serving the floor (getOpencodeCliVersion) but wait the full cadence.
    nextCheckAt = now() + TTL_MS + jitter(random, SUCCESS_JITTER_MS);
  } catch {
    failureCount += 1;
    const backoff = Math.min(BACKOFF_BASE_MS * 2 ** (failureCount - 1), BACKOFF_MAX_MS);
    nextCheckAt = now() + backoff + jitter(random, FAILURE_JITTER_MS);
  } finally {
    clearTimeout(timer);
    try { lastCheckedAt = now(); } catch { /* a throwing clock must not mask the poll outcome */ }
    inflight = null;
  }
}

// Shared poll path. Never throws; failures keep the last known value and
// reschedule via lookup()'s cadence/backoff.
// Preconditions: fetchImpl (when given) is fetch-shaped; deps.now/deps.random
// (when given) are zero-arg functions returning a timestamp / a number in [0,1).
// Postconditions: resolves to getOpencodeCliVersion() either way. An
// in-flight lookup is always shared, never duplicated.
async function pollOpencodeCliVersion(fetchImpl, deps, force) {
  try {
    const now = typeof deps?.now === "function" ? deps.now : Date.now;
    const random = typeof deps?.random === "function" ? deps.random : Math.random;
    if (pinned) return getOpencodeCliVersion();
    if (!force && now() < nextCheckAt) return getOpencodeCliVersion();
    if (!inflight) {
      const impl = fetchImpl ?? (typeof globalThis !== "undefined" ? globalThis.fetch : undefined);
      inflight = lookup(impl, now, random);
    }
    await inflight;
  } catch {
    // lookup() already schedules backoff and never throws; this guards the
    // freshness path (e.g. a throwing injected now) so callers never fail.
  }
  return getOpencodeCliVersion();
}

// Refresh if stale (the ~12h cadence; failures back off sooner).
export async function ensureOpencodeCliVersion(fetchImpl, deps = {}) {
  return pollOpencodeCliVersion(fetchImpl, deps, false);
}

// Fetch on demand, ignoring the schedule — the provider screen's manual
// refresh. A pinned env override still wins and no lookup is started.
export async function refreshOpencodeCliVersion(fetchImpl, deps = {}) {
  return pollOpencodeCliVersion(fetchImpl, deps, true);
}
