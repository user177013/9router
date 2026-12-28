"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import PropTypes from "prop-types";
import Card from "@/shared/components/Card";
import Button from "@/shared/components/Button";
import { Skeleton } from "@/shared/components/Loading";
import {
  ERROR_CLASS_META,
  LOW_SAMPLE_ATTEMPTS,
  compareProvidersByWorstSuccess,
} from "@/shared/utils/healthStats";
import { getProviderIconSrc, markProviderIconMissing } from "@/shared/utils/providerIcon";

const POLL_INTERVAL_MS = 20000;

const TONE_TEXT = {
  danger: "text-danger",
  warning: "text-warning",
  info: "text-info",
  neutral: "text-text-muted",
};

const TONE_BAR = {
  danger: "bg-danger",
  warning: "bg-warning",
  info: "bg-info",
  neutral: "bg-text-muted",
};

const TONE_BADGE = {
  danger: "bg-danger/10 text-danger",
  warning: "bg-warning/10 text-warning",
  info: "bg-info/10 text-info",
  neutral: "bg-surface-2 text-text-muted",
};

const fmt = (n) => new Intl.NumberFormat().format(n || 0);

function fmtPct(rate) {
  if (rate == null || Number.isNaN(rate)) return "—";
  if (rate >= 1) return "100%";
  if (rate <= 0) return "0%";
  return `${(rate * 100).toFixed(1)}%`;
}

function fmtDateTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function fmtAgo(iso) {
  if (!iso) return "—";
  const diffMins = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (diffMins < 1) return "Just now";
  if (diffMins < 60) return `${diffMins}m ago`;
  if (diffMins < 1440) return `${Math.floor(diffMins / 60)}h ago`;
  return new Date(iso).toLocaleDateString();
}

function fmtMs(ms) {
  if (ms == null) return "—";
  if (ms >= 10000) return `${(ms / 1000).toFixed(1)}s`;
  return `${fmt(ms)}ms`;
}

function detailsHref({ provider, model, status }) {
  const params = new URLSearchParams({ tab: "details" });
  if (provider) params.set("provider", provider);
  if (model) params.set("model", model);
  if (status) params.set("status", status);
  return `/dashboard/usage?${params.toString()}`;
}

/**
 * Success-rate thresholds are deliberately blunt: below 90% is a problem an
 * operator should act on, 90-98% is a warning, 98%+ is healthy. Small samples
 * are muted instead of colored so 1/1 never looks like a perfect provider.
 * @param {{rate: number|null, attempts: number}} args
 * @returns {{tone: string, bar: string}}
 */
function rateTone(rate, attempts) {
  if (rate == null || attempts < LOW_SAMPLE_ATTEMPTS) {
    return { tone: "text-text-muted", bar: "bg-text-subtle" };
  }
  if (rate >= 0.98) return { tone: "text-success", bar: "bg-success" };
  if (rate >= 0.9) return { tone: "text-warning", bar: "bg-warning" };
  return { tone: "text-danger", bar: "bg-danger" };
}

function SuccessMeter({ rate, attempts, successes }) {
  const { tone, bar } = rateTone(rate, attempts);
  const width = rate == null ? 0 : Math.max(0, Math.min(100, rate * 100));
  const lowSample = attempts > 0 && attempts < LOW_SAMPLE_ATTEMPTS;
  return (
    <div
      className="flex min-w-[150px] items-center gap-2"
      title={lowSample ? `Low sample: ${fmt(successes)}/${fmt(attempts)} attempts` : `${fmt(successes)}/${fmt(attempts)} succeeded`}
    >
      <div className="h-1.5 w-16 shrink-0 overflow-hidden rounded-full bg-surface-2">
        <div className={`h-full rounded-full ${bar}`} style={{ width: `${width}%` }} />
      </div>
      <span className={`font-medium ${tone}`}>{fmtPct(rate)}</span>
      <span className="text-[11px] text-text-muted tabular-nums">{fmt(successes)}/{fmt(attempts)}</span>
    </div>
  );
}

SuccessMeter.propTypes = {
  rate: PropTypes.number,
  attempts: PropTypes.number.isRequired,
  successes: PropTypes.number.isRequired,
};

function ErrorClassBadge({ errorKey, count }) {
  const meta = ERROR_CLASS_META[errorKey] || ERROR_CLASS_META.unknown;
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-semibold ${TONE_BADGE[meta.tone] || TONE_BADGE.neutral}`}
      title={meta.hint}
    >
      {meta.label}
      {count ? <span className="font-mono font-normal opacity-80">×{fmt(count)}</span> : null}
    </span>
  );
}

ErrorClassBadge.propTypes = {
  errorKey: PropTypes.string.isRequired,
  count: PropTypes.number,
};

function ProviderLink({ provider, name }) {
  const [imgFailed, setImgFailed] = useState(false);
  const src = imgFailed ? null : getProviderIconSrc(provider);
  return (
    <Link
      href={detailsHref({ provider })}
      title={`View ${name} requests`}
      className="inline-flex min-w-0 max-w-full items-center gap-2 rounded-md text-text-main hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
    >
      {src ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={src}
          alt=""
          className="size-4 shrink-0 object-contain"
          loading="lazy"
          decoding="async"
          onError={() => {
            markProviderIconMissing(provider);
            setImgFailed(true);
          }}
        />
      ) : (
        <span aria-hidden="true" className="material-symbols-outlined text-[16px] text-text-muted">dns</span>
      )}
      <span className="truncate font-medium">{name}</span>
    </Link>
  );
}

ProviderLink.propTypes = {
  provider: PropTypes.string.isRequired,
  name: PropTypes.string.isRequired,
};

function SortToggle({ value, onChange }) {
  const options = [
    { value: "worst", label: "Worst success" },
    { value: "success", label: "Best success" },
  ];
  return (
    <div className="inline-flex items-center gap-1 rounded-full lg-inset p-1" role="group" aria-label="Sort providers">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
          className={`rounded-full px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
            value === option.value
              ? "bg-white/90 text-text-main shadow-sm dark:bg-white/12"
              : "text-text-muted hover:text-text-main"
          }`}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

SortToggle.propTypes = {
  value: PropTypes.string.isRequired,
  onChange: PropTypes.func.isRequired,
};

function HealthSkeleton() {
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Card padding="sm">
        <div className="flex items-center justify-between gap-3">
          <div className="flex flex-col gap-2">
            <Skeleton className="h-3.5 w-64" />
            <Skeleton className="h-3 w-44" />
          </div>
          <Skeleton className="h-8 w-24 rounded-full" />
        </div>
      </Card>
      <Card padding="none" className="overflow-hidden">
        <div className="border-b border-border-subtle px-4 py-3">
          <Skeleton className="h-4 w-32" />
        </div>
        <div className="flex flex-col gap-3 p-4">
          {Array.from({ length: 5 }, (_, i) => (
            <div key={i} className="flex items-center gap-4">
              <Skeleton className="h-4 w-36" />
              <Skeleton className="h-3 w-16" />
              <Skeleton className="h-3 w-40" />
              <Skeleton className="ml-auto h-3 w-20" />
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}

export default function HealthTab({ period = "7d" }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [fetching, setFetching] = useState(false);
  const [error, setError] = useState(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [sortMode, setSortMode] = useState("worst");
  const hasDataRef = useRef(false);
  const abortRef = useRef(null);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    if (hasDataRef.current) setFetching(true);
    else setLoading(true);
    try {
      const res = await fetch(`/api/usage/health?period=${encodeURIComponent(period)}`, {
        signal: controller.signal,
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`Request failed (${res.status})`);
      const json = await res.json();
      if (controller.signal.aborted) return;
      hasDataRef.current = true;
      setData(json);
      setError(null);
    } catch (err) {
      if (err?.name === "AbortError") return;
      setError(err?.message || "Failed to load health stats");
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
        setFetching(false);
      }
    }
  }, [period]);

  useEffect(() => {
    // Fetch-on-mount/period-change; `load()` sets the loading flag synchronously
    // so the skeleton paints immediately. Same pattern as the other data tabs.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load();
  }, [load, reloadKey]);

  useEffect(() => {
    const timer = setInterval(() => {
      if (!document.hidden) load();
    }, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [load]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const providers = useMemo(() => {
    const list = [...(data?.providers || [])];
    if (sortMode === "success") {
      list.sort((a, b) => {
        const ra = a.successRate ?? -1;
        const rb = b.successRate ?? -1;
        return rb - ra || b.attempts - a.attempts || a.provider.localeCompare(b.provider);
      });
    } else {
      list.sort(compareProvidersByWorstSuccess);
    }
    return list;
  }, [data, sortMode]);

  const failingModels = useMemo(
    () => (data?.models || []).filter((m) => m.failures > 0).slice(0, 8),
    [data]
  );

  if (loading && !data) return <HealthSkeleton />;

  if (error && !data) {
    return (
      <Card className="flex flex-col items-start gap-3">
        <p className="text-sm text-danger" role="alert">{error}</p>
        <Button variant="outline" size="sm" icon="refresh" onClick={() => setReloadKey((k) => k + 1)}>
          Try again
        </Button>
      </Card>
    );
  }

  if (!data) return null;

  const { summary, window: windowMeta, recording, errorClasses } = data;
  const coverageText =
    windowMeta?.from && windowMeta?.to
      ? `${fmtDateTime(windowMeta.from)} → ${fmtDateTime(windowMeta.to)}`
      : "no records";
  const overallTone = rateTone(summary.successRate, summary.attempts).tone;
  const recordingOff = recording && recording.enabled === false;
  const noAttempts = summary.attempts === 0;
  const noRowsAtAll = (windowMeta?.count || 0) === 0;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {recordingOff && (
        <div
          role="status"
          className="flex items-start gap-2 rounded-[14px] border border-warning/30 bg-warning/10 px-3 py-2.5 text-xs text-warning"
        >
          <span className="material-symbols-outlined text-[18px] leading-none">warning</span>
          <p className="min-w-0">
            Request recording is off, so health data is not updating.
            {recording.envKillSwitch
              ? " OBSERVABILITY_ENABLED=false is set in the environment and overrides the dashboard toggle."
              : " Turn on Observability in Profile to resume recording."}
            {!recording.envKillSwitch && (
              <Link href="/dashboard/profile" className="ml-1 font-semibold underline underline-offset-2 hover:text-text-main">
                Open Profile
              </Link>
            )}
          </p>
        </div>
      )}

      {/* Coverage + overall figures in one strip: the window is count-capped,
          so operators need to know how far back these numbers actually reach. */}
      <Card padding="sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-text-muted">
              <span className="material-symbols-outlined text-[16px] leading-none">schedule</span>
              <span>Retained window</span>
              <span className="font-medium text-text-main tabular-nums">{coverageText}</span>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">{fmt(windowMeta?.count)} records</span>
              {windowMeta?.capped && (
                <span
                  className="inline-flex items-center gap-1 rounded-full bg-warning/10 px-2 py-0.5 text-[10px] font-semibold text-warning"
                  title={`Retention cap is ${fmt(windowMeta.maxRecords)} records; older records are pruned automatically`}
                >
                  Capped at {fmt(windowMeta.maxRecords)}
                </span>
              )}
              {windowMeta?.scanLimitHit && (
                <span className="text-[11px] text-warning">
                  showing newest {fmt(windowMeta.scanned)} of {fmt(windowMeta.inPeriod)} in period
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs tabular-nums">
              <span className="text-text-muted">
                Overall success{" "}
                <span className={`font-semibold ${overallTone}`}>{fmtPct(summary.successRate)}</span>
              </span>
              <span className="text-text-muted">{fmt(summary.attempts)} attempts</span>
              {summary.failures > 0 && <span className="text-danger">{fmt(summary.failures)} failed</span>}
              {summary.aborted > 0 && <span className="text-text-muted">{fmt(summary.aborted)} client aborted</span>}
              {summary.pending > 0 && <span className="text-text-muted">{fmt(summary.pending)} in flight</span>}
            </div>
          </div>
          <Button
            variant="ghost"
            size="sm"
            icon="refresh"
            loading={fetching}
            onClick={() => setReloadKey((k) => k + 1)}
          >
            Refresh
          </Button>
        </div>
      </Card>

      {noAttempts ? (
        <Card className="flex flex-col items-start gap-2 py-8">
          <span className="material-symbols-outlined text-[28px] text-text-muted">health_and_safety</span>
          <h3 className="text-sm font-semibold text-text-main">
            {noRowsAtAll ? "No requests recorded yet" : "No requests in this period"}
          </h3>
          <p className="max-w-[60ch] text-xs leading-relaxed text-text-muted">
            {noRowsAtAll
              ? "Health stats appear after the next chat request completes through the gateway."
              : `Retained records cover ${coverageText}. Switch the period selector to All to see them.`}
          </p>
        </Card>
      ) : (
        <>
          <Card padding="none" className="overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-4 py-3">
              <h3 className="text-sm font-semibold text-text-main">Provider health</h3>
              <SortToggle value={sortMode} onChange={setSortMode} />
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[900px] text-left text-sm tabular-nums">
                <thead className="bg-[var(--lg-pane-tint)] text-[11px] uppercase tracking-wide text-text-muted">
                  <tr>
                    <th className="px-4 py-2 font-medium">Provider</th>
                    <th className="px-4 py-2 text-right font-medium">Attempts</th>
                    <th className="px-4 py-2 font-medium">Success</th>
                    <th className="px-4 py-2 text-right font-medium">p95</th>
                    <th className="px-4 py-2 font-medium">Top failure</th>
                    <th className="whitespace-nowrap px-4 py-2 text-right font-medium">Last success</th>
                    <th className="whitespace-nowrap px-4 py-2 text-right font-medium">Last failure</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-subtle">
                  {providers.map((entry) => (
                    <tr key={entry.provider} className="transition-colors hover:bg-white/40 dark:hover:bg-white/[0.04]">
                      <td className="max-w-[240px] px-4 py-2.5">
                        <ProviderLink provider={entry.provider} name={entry.providerName || entry.provider} />
                      </td>
                      <td className="px-4 py-2.5 text-right">
                        <div className="font-medium">{fmt(entry.attempts)}</div>
                        {entry.failures > 0 && (
                          <Link
                            href={detailsHref({ provider: entry.provider, status: "error" })}
                            className="text-[11px] text-danger hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                            title={`View ${entry.providerName || entry.provider} failures`}
                          >
                            {fmt(entry.failures)} failed
                          </Link>
                        )}
                      </td>
                      <td className="px-4 py-2.5">
                        <SuccessMeter rate={entry.successRate} attempts={entry.attempts} successes={entry.successes} />
                      </td>
                      <td className="px-4 py-2.5 text-right text-text-muted">{fmtMs(entry.p95LatencyMs)}</td>
                      <td className="px-4 py-2.5">
                        {entry.topError ? (
                          <ErrorClassBadge errorKey={entry.topError} count={entry.errorClasses?.[entry.topError]} />
                        ) : (
                          <span className="text-text-muted">—</span>
                        )}
                      </td>
                      <td
                        className="whitespace-nowrap px-4 py-2.5 text-right text-text-muted"
                        title={entry.lastSuccess ? fmtDateTime(entry.lastSuccess) : undefined}
                      >
                        {fmtAgo(entry.lastSuccess)}
                      </td>
                      <td
                        className="whitespace-nowrap px-4 py-2.5 text-right text-text-muted"
                        title={entry.lastFailure ? fmtDateTime(entry.lastFailure) : undefined}
                      >
                        {fmtAgo(entry.lastFailure)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>

          <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
            <Card padding="none" className="overflow-hidden">
              <div className="flex items-center justify-between gap-2 border-b border-border-subtle px-4 py-3">
                <h3 className="text-sm font-semibold text-text-main">Most failing models</h3>
                <span className="text-[11px] text-text-muted tabular-nums">
                  {fmt(summary.failingModelCount)} of {fmt(summary.modelCount)} models
                </span>
              </div>
              {failingModels.length === 0 ? (
                <p className="px-4 py-6 text-xs text-text-muted">No failures recorded in this period.</p>
              ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[520px] text-left text-sm tabular-nums">
                  <thead className="bg-[var(--lg-pane-tint)] text-[11px] uppercase tracking-wide text-text-muted">
                    <tr>
                      <th className="px-4 py-2 font-medium">Model</th>
                      <th className="px-4 py-2 text-right font-medium">Failures</th>
                      <th className="px-4 py-2 font-medium">Success</th>
                      <th className="px-4 py-2 font-medium">Main failure</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-subtle">
                    {failingModels.map((entry) => (
                      <tr
                        key={`${entry.provider}:${entry.model}`}
                        className="transition-colors hover:bg-white/40 dark:hover:bg-white/[0.04]"
                      >
                        <td className="max-w-[260px] px-4 py-2.5">
                          <Link
                            href={detailsHref({ provider: entry.provider, model: entry.model })}
                            title={`View ${entry.provider}/${entry.model} requests`}
                            className="block rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                          >
                            <span className="block truncate font-mono text-[13px] text-text-main hover:underline">{entry.model}</span>
                            <span className="block truncate text-[11px] text-text-muted">{entry.providerName || entry.provider}</span>
                          </Link>
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          <Link
                            href={detailsHref({ provider: entry.provider, model: entry.model, status: "error" })}
                            className="font-medium text-danger hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                          >
                            {fmt(entry.failures)}
                          </Link>
                        </td>
                        <td className="px-4 py-2.5">
                          <SuccessMeter rate={entry.successRate} attempts={entry.attempts} successes={entry.successes} />
                        </td>
                        <td className="px-4 py-2.5">
                          {entry.topError ? (
                            <ErrorClassBadge errorKey={entry.topError} count={entry.errorClasses?.[entry.topError]} />
                          ) : (
                            <span className="text-text-muted">—</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              )}
            </Card>

            <Card padding="none" className="overflow-hidden">
              <div className="border-b border-border-subtle px-4 py-3">
                <h3 className="text-sm font-semibold text-text-main">Failure breakdown</h3>
              </div>
              {errorClasses.length === 0 ? (
                <p className="px-4 py-6 text-xs text-text-muted">Nothing has failed in this period.</p>
              ) : (
              <ul className="divide-y divide-border-subtle">
                {errorClasses.map((item) => {
                  const tone = item.tone || "neutral";
                  const shareWidth = Math.max(2, Math.min(100, (item.share || 0) * 100));
                  return (
                    <li key={item.key}>
                      <Link
                        href={detailsHref({ status: "error" })}
                        title={`View error requests (${item.label})`}
                        className="block px-4 py-2.5 transition-colors hover:bg-white/40 dark:hover:bg-white/[0.04] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                      >
                        <div className="flex items-center justify-between gap-3">
                          <span className={`text-sm font-medium ${TONE_TEXT[tone] || TONE_TEXT.neutral}`}>{item.label}</span>
                          <span className="shrink-0 text-sm font-semibold tabular-nums">
                            {fmt(item.count)}
                            <span className="ml-1.5 text-[11px] font-normal text-text-muted">{fmtPct(item.share)}</span>
                          </span>
                        </div>
                        <p className="mt-0.5 flex items-baseline justify-between gap-2 text-[11px] text-text-muted">
                          <span className="min-w-0">{item.hint}</span>
                          <span
                            className="shrink-0 tabular-nums"
                            title={item.lastFailure ? fmtDateTime(item.lastFailure) : undefined}
                          >
                            {fmtAgo(item.lastFailure)}
                          </span>
                        </p>
                        <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-surface-2">
                          <div
                            className={`h-full rounded-full ${TONE_BAR[tone] || TONE_BAR.neutral}`}
                            style={{ width: `${shareWidth}%` }}
                          />
                        </div>
                        {item.sample?.message && (
                          <p className="mt-1.5 truncate font-mono text-[11px] text-text-subtle" title={item.sample.message}>
                            {item.sample.message}
                          </p>
                        )}
                      </Link>
                    </li>
                  );
                })}
              </ul>
              )}
            </Card>
          </div>

          <p className="text-[11px] leading-relaxed text-text-muted">
            Success rate = successes ÷ (successes + failures). Client aborts and in-flight streams are excluded.
            Rates on fewer than {LOW_SAMPLE_ATTEMPTS} attempts are muted and ranked after providers with more samples.
          </p>
        </>
      )}
    </div>
  );
}

HealthTab.propTypes = {
  period: PropTypes.string,
};
