"use client";

import { useState, useEffect, useLayoutEffect, useRef, useMemo } from "react";
import { Card, Button } from "@/shared/components";
import { cn } from "@/shared/utils/cn";
import { CONSOLE_LOG_CONFIG } from "@/shared/constants/config";
import { topmostAnchor, isPinnedToBottom } from "@/shared/utils/scrollFollow";

const GREEN = "text-[#23D18B]";
const YELLOW = "text-[#E5E510]";
const RED = "text-[#F87171]";
const MAGENTA = "text-[#D9A9EC]";
const MUTED = "text-[#9CA3AF]";

const LEVEL_COLORS = {
  log: GREEN,
  info: GREEN,
  warn: YELLOW,
  error: RED,
  debug: MAGENTA,
};

// Filter toggles, ordered by severity. `dot` reuses the level color so the
// chip key and the line coloring always agree.
const LOG_LEVEL_FILTERS = [
  { key: "info", label: "Info", dot: "bg-blue-400" },
  { key: "warning", label: "Warning", dot: "bg-yellow-400" },
  { key: "error", label: "Error", dot: "bg-red-400" },
  { key: "debug", label: "Debug", dot: "bg-purple-400" },
];

const FILTER_STORAGE_KEY = "console-log:filters";

/**
 * Normalizes stored filter preferences into valid filter state.
 * Postcondition: every known level key, `showTokenRefresh` and `showCombo` is a boolean;
 * missing or non-boolean entries fall back to shown (`true`), so a stale or
 * hand-edited stored shape can never hide all output.
 */
function normalizeFilters(value) {
  const levels = value && typeof value === "object" ? value.activeLevels : null;
  const activeLevels = {};
  for (const { key } of LOG_LEVEL_FILTERS) {
    activeLevels[key] = levels && typeof levels[key] === "boolean" ? levels[key] : true;
  }
  return {
    activeLevels,
    showTokenRefresh:
      value && typeof value.showTokenRefresh === "boolean" ? value.showTokenRefresh : true,
    showCombo: value && typeof value.showCombo === "boolean" ? value.showCombo : true,
  };
}

const CONTEXT_COLOR = "text-[#7FB4CA]";

// "[12:34:56] " | symbols before the tag | "[CONTEXT]" | message
const LINE_RE = /^(\[\d{1,2}:\d{2}:\d{2}\]\s*)?(?:([^\w[\]]*)(\[[A-Za-z][^\]\n]*\]))?([\s\S]*)$/;

function renderEntry({ line, level }) {
  const [, time, symbol, context, message] = line.match(LINE_RE);
  return (
    <span className={LEVEL_COLORS[level] || LEVEL_COLORS.log}>
      {time && <span className={MUTED}>{time}</span>}
      {symbol}
      {context && <span className={CONTEXT_COLOR}>{context}</span>}
      {message}
    </span>
  );
}

// Buckets an entry by severity: explicit console level first (warn/error/debug),
// then marker emoji or [LEVEL] tags in the text, else informational.
function classifyEntry(entry) {
  const line = entry?.line ?? "";
  if (entry?.level === "error") return "error";
  if (entry?.level === "warn") return "warning";
  if (entry?.level === "debug") return "debug";
  if (line.includes("❌") || line.includes("💥") || /\[ERROR\]/i.test(line)) return "error";
  if (line.includes("⚠️") || /\[WARN(ING)?\]/i.test(line)) return "warning";
  if (line.includes("🔍") || /\[DEBUG\]/i.test(line)) return "debug";
  return "info";
}

// Info-level token-refresh lines ("successfully refreshed", dedup/cache hits,
// "connection refresh finished") dominate the console when many connections
// refresh on a schedule — the 100+-line spam. They carry no new signal, so the
// "Token Refresh" toggle hides exactly these: info-level lines mentioning a
// token. WARN/ERROR token lines (spent single-use refresh tokens, re-auth
// required, refresh HTTP failures) are actionable and stay visible regardless,
// so quieting the noise never loses the useful signal.
function isTokenSpam(entry) {
  const line = entry?.line ?? "";
  return classifyEntry(entry) === "info" && /\btoken|_token/i.test(line);
}

// Combo requests emit the same patterned info lines on every call: an entry
// line (Combo "name" with N models/providers, strategy: ...) from the handlers,
// then Trying model / Model ... succeeded under the [COMBO] tag, or the
// [FUSION] panel lines for fusion combos. Like token refresh, these carry no
// new signal on success, so the "Combo" toggle hides exactly these info-level
// lines. WARN/ERROR combo lines (fallback, all models failed) stay visible.
function isComboSpam(entry) {
  const line = entry?.line ?? "";
  return classifyEntry(entry) === "info" && (/\[(COMBO|FUSION)\]/i.test(line) || /\bCombo\s+"/.test(line));
}

// Monotonic, stable line id. Module-scoped so ids never collide within a
// session. Keying rows by array index instead would let a top-trim silently
// reuse a DOM node for a *different* line, which is what made the viewport
// drift a line per entry while the reader was copying.
let nextLogId = 1;

function normalizeEntry(entry) {
  if (typeof entry === "string") return { line: entry, level: "log" };
  return {
    line: typeof entry?.line === "string" ? entry.line : "",
    level: typeof entry?.level === "string" ? entry.level : "log",
  };
}

/**
 * Console-log view pinned to the reader's position rather than to the moving
 * tail. The buffer trims its oldest lines once it exceeds `maxLines`; because
 * rows are keyed by a stable id, a trim genuinely removes the old DOM nodes,
 * and the scroll container would otherwise let the visible window slide down
 * a line per entry while the reader is copying (#3838 follow-up).
 *
 * Two pinning strategies, chosen by where the reader sits. Idling at the very
 * bottom means "follow the live tail": new lines and top-trims keep the view
 * glued to the newest line. Anywhere else, the viewport is anchored to "the
 * stable id of the topmost visible line plus how far the viewport top sits
 * inside that line" and re-pinned after every re-layout. The anchor is only
 * ever read back against the container, so it is independent of the current
 * `scrollTop` and survives both bottom appends (a no-op) and top trims
 * (compensated). Scrolling up out of the bottom releases the tail-follow and
 * switches to the anchor; scrolling back down re-engages it.
 *
 * Preconditions: each log line is a string appended in arrival order; the cap
 * comes from `CONSOLE_LOG_CONFIG.maxLines`.
 * Side effects: reads/writes the module `nextLogId` counter; sets scroll on the
 * container (via `useLayoutEffect`) before paint.
 */
export default function ConsoleLogClient() {
  const [connected, setConnected] = useState(false);
  const [logMap, setLogMap] = useState({});
  const [logIds, setLogIds] = useState([]);
  const logRef = useRef(null);

  // Authoritative line state kept in refs so the one-shot SSE handler always
  // works off the latest values, not the empty state captured at first render.
  const idsRef = useRef([]);
  const mapRef = useRef({});
  // Stable-id anchor of the viewport: { lineId, offset }.
  const anchorRef = useRef(null);
  // True after the one-time "open at the newest line" positioning is done; from
  // then on every re-layout only restores the reader's anchor.
  const positionedRef = useRef(false);
  // Reader intent: true while they are idling at the bottom ("show me new
  // entries live"), false once they scroll up out of the tail ("leave me
  // reading"). Drives which re-pin strategy the layout effect applies.
  const followTailRef = useRef(true);

  const [activeLevels, setActiveLevels] = useState(() => ({
    info: true,
    warning: true,
    error: true,
    debug: true,
  }));
  const toggleLevel = (key) =>
    setActiveLevels((prev) => ({ ...prev, [key]: !prev[key] }));

  // Token-refresh spam suppression, independent of the level toggles. Default
  // on (no suppression, current behavior); turn off to quiet the 100+ refresh
  // lines without hiding token warnings/errors.
  const [showTokenRefresh, setShowTokenRefresh] = useState(true);
  const [showCombo, setShowCombo] = useState(true);

  // Filters persist across visits/remounts. Hydration runs in an effect (not a
  // lazy initializer) to match the server-rendered defaults, and saving is
  // gated on it so the defaults cannot overwrite the stored choice on mount.
  const [filtersHydrated, setFiltersHydrated] = useState(false);
  // One-time read from external storage, so the sync setState is intentional;
  // a lazy initializer would instead mismatch the server-rendered defaults.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(FILTER_STORAGE_KEY);
      if (raw) {
        const stored = normalizeFilters(JSON.parse(raw));
        setActiveLevels(stored.activeLevels);
        setShowTokenRefresh(stored.showTokenRefresh);
        setShowCombo(stored.showCombo);
      }
    } catch {
      // Unavailable or malformed storage keeps the shown-by-default filters.
    }
    setFiltersHydrated(true);
  }, []);
  /* eslint-enable react-hooks/set-state-in-effect */

  useEffect(() => {
    if (!filtersHydrated) return;
    try {
      window.localStorage.setItem(
        FILTER_STORAGE_KEY,
        JSON.stringify({ activeLevels, showTokenRefresh, showCombo })
      );
    } catch {
      // Persistence is best-effort; the in-memory filter still applies.
    }
  }, [activeLevels, showTokenRefresh, showCombo, filtersHydrated]);

  const commit = (ids, map) => {
    setLogIds(ids);
    setLogMap(map);
  };

  /**
   * Append lines by stable id, trimming oldest past the cap.
   * Preconditions: `lines` is a string list in arrival order.
   * Postcondition: the ordered id list and id->text map are extended, with the
   * oldest ids dropped once the cap is exceeded.
   */
  const addLines = (lines) => {
    if (!Array.isArray(lines) || lines.length === 0) return;
    const ids = idsRef.current.slice();
    const map = { ...mapRef.current };
    for (const raw of lines) {
      const id = nextLogId++;
      map[id] = normalizeEntry(raw);
      ids.push(id);
    }
    const cap = CONSOLE_LOG_CONFIG.maxLines;
    if (ids.length > cap) {
      const dropped = ids.splice(0, ids.length - cap);
      for (const id of dropped) delete map[id];
    }
    idsRef.current = ids;
    mapRef.current = map;
    commit(ids, map);
  };

  const handleClear = async () => {
    try {
      await fetch("/api/translator/console-logs", { method: "DELETE" });
      // UI cleared via SSE "clear" event
    } catch (err) {
      console.error("Failed to clear console logs:", err);
    }
  };

  // Visible lines = buffer lines whose level is toggled on. Recomputed only when
  // the buffer or the active set changes, so the scroll-anchor effect below keys
  // off this reference and re-pins on both appends and filter changes.
  const shownIds = useMemo(
    () =>
      logIds.filter((id) => {
        const entry = logMap[id] ?? { line: "", level: "log" };
        if (!activeLevels[classifyEntry(entry)]) return false;
        if (!showTokenRefresh && isTokenSpam(entry)) return false;
        if (!showCombo && isComboSpam(entry)) return false;
        return true;
      }),
    [logIds, logMap, activeLevels, showTokenRefresh, showCombo]
  );

  useEffect(() => {
    const es = new EventSource("/api/translator/console-logs/stream");

    es.onopen = () => setConnected(true);

    es.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === "init") {
        addLines(Array.isArray(msg.logs) ? msg.logs : []);
      } else if (msg.type === "line") {
        addLines([msg.line]);
      } else if (msg.type === "lines") {
        addLines(msg.lines);
      } else if (msg.type === "clear") {
        idsRef.current = [];
        mapRef.current = {};
        commit([], {});
        anchorRef.current = null;
        // After a clear the reader is back at the top; re-open at the next
        // newest line.
        positionedRef.current = false;
      }
    };

    es.onerror = () => setConnected(false);

    return () => es.close();
    // One-shot EventSource: `addLines` reads refs, so its identity is not a
    // dependency. Listing it would re-open the stream every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Record the topmost visible line as the anchor. Runs on scroll, where it
  // reflects where the reader actually is, before the next re-layout can move
  // anything.
  const captureAnchor = (el) => {
    const rows = Array.from(el.querySelectorAll("[data-log-id]"));
    if (rows.length === 0) {
      anchorRef.current = null;
      return;
    }
    const tops = rows.map((row) => row.offsetTop);
    const { index, offset } = topmostAnchor(tops, el.scrollTop);
    anchorRef.current = { lineId: Number(rows[index].dataset.logId), offset };
  };

  // Scroll is the only user-initiated position change, so it is the one
  // moment where the intent is observable: at the bottom the reader wants
  // the live tail, anywhere else they are reading and want to stay put.
  // Programmatic re-pins also fire scroll events, but they only ever land
  // where the intent already says they should, so the flag stays consistent.
  const handleScroll = () => {
    const el = logRef.current;
    followTailRef.current = isPinnedToBottom(el);
    if (!followTailRef.current) captureAnchor(el);
  };

  // Re-pin the viewport after every content re-layout (append or top-trim) so
  // the reader's visible window never moves on its own. Runs before paint.
  useLayoutEffect(() => {
    const el = logRef.current;
    if (!el || shownIds.length === 0) return;
    if (!positionedRef.current) {
      // First time: open the console at the newest line, then lock it in as
      // the anchor.
      el.scrollTop = el.scrollHeight;
      positionedRef.current = true;
      followTailRef.current = true;
      captureAnchor(el);
      return;
    }
    // Idling at the bottom: keep the view glued to the live tail, so both
    // appends and top-trims leave the newest lines in view.
    if (followTailRef.current) {
      el.scrollTop = el.scrollHeight;
      return;
    }
    const anchor = anchorRef.current;
    if (anchor && anchor.lineId != null) {
      const row = el.querySelector(`[data-log-id="${anchor.lineId}"]`);
      if (row) {
        el.scrollTop = row.offsetTop + anchor.offset;
        return;
      }
    }
    // Anchored line was trimmed off the top (reader was at the very top of a
    // full buffer). Nothing left to hold; re-anchor to the new topmost line.
    captureAnchor(el);
  }, [shownIds]);

  return (
    <div className="">
      <Card>
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-3 pb-2">
          <div role="group" aria-label="Filter log levels, token refresh and combo spam" className="flex flex-wrap items-center gap-1.5">
            {LOG_LEVEL_FILTERS.map((lvl) => {
              const active = activeLevels[lvl.key];
              return (
                <button
                  key={lvl.key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => toggleLevel(lvl.key)}
                  className={cn(
                    "flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-all",
                    active
                      ? "border-border-subtle bg-bg/60 text-text-main"
                      : "border-transparent text-text-muted/40 hover:text-text-muted"
                  )}
                >
                  <span className={cn("size-2 rounded-full transition-opacity", lvl.dot, active ? "" : "opacity-30")} />
                  {lvl.label}
                </button>
              );
            })}
            <span aria-hidden className="h-4 w-px bg-border" />
            <button
              type="button"
              aria-pressed={showTokenRefresh}
              title={showTokenRefresh ? "All token lines shown. Turn off to hide info-level refresh spam (warnings & errors stay)." : "Hiding info-level token-refresh spam. Warnings & errors stay visible."}
              onClick={() => setShowTokenRefresh((v) => !v)}
              className={cn(
                "flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-all",
                showTokenRefresh
                  ? "border-border-subtle bg-bg/60 text-text-main"
                  : "border-transparent text-text-muted/40 hover:text-text-muted"
              )}
            >
              <span className={cn("size-2 rounded-full bg-cyan-400 transition-opacity", showTokenRefresh ? "" : "opacity-30")} />
              Token Refresh
            </button>
            <button
              type="button"
              aria-pressed={showCombo}
              title={showCombo ? "All combo lines shown. Turn off to hide info-level combo spam (warnings & errors stay)." : "Hiding info-level combo spam. Warnings & errors stay visible."}
              onClick={() => setShowCombo((v) => !v)}
              className={cn(
                "flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-all",
                showCombo
                  ? "border-border-subtle bg-bg/60 text-text-main"
                  : "border-transparent text-text-muted/40 hover:text-text-muted"
              )}
            >
              <span className={cn("size-2 rounded-full bg-pink-400 transition-opacity", showCombo ? "" : "opacity-30")} />
              Combo
            </button>
          </div>
          <Button size="sm" variant="outline" icon="delete" onClick={handleClear}>
            Clear
          </Button>
        </div>
        <div
          ref={logRef}
          role="log"
          aria-live="polite"
          onScroll={handleScroll}
          className="relative bg-[#38383A] rounded-b-[14px] p-4 text-xs font-mono h-[calc(100dvh-14rem)] min-h-[280px] overflow-y-auto"
        >
          {shownIds.length === 0 ? (
            <span className={MUTED}>
              {logIds.length === 0 ? "No console logs yet." : "No logs match the active filters."}
            </span>
          ) : (
            <div className="space-y-0.5">
              {shownIds.map((id) => (
                <div key={id} data-log-id={id}>
                  {renderEntry(logMap[id] ?? { line: "", level: "log" })}
                </div>
              ))}
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}
