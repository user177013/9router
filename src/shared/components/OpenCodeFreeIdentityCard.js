"use client";

import { useCallback, useEffect, useState } from "react";
import Card from "./Card";
import Button from "./Button";
import Badge from "./Badge";

const IDENTITY_URL = "/api/providers/opencode/opencode-identity";

function formatChecked(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleString();
}

// Manual counterpart to the executor's automatic rotation on quota
// rejection: same session + synthesized env dir reroll, operator-triggered.
export default function OpenCodeFreeIdentityCard() {
  const [state, setState] = useState(null);
  const [busyAction, setBusyAction] = useState(null);
  const [confirmingReset, setConfirmingReset] = useState(false);
  const [flash, setFlash] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    fetch(IDENTITY_URL, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((data) => { if (!cancelled) setState(data); })
      .catch(() => { if (!cancelled) setError("Couldn't load the current OpenCode Free identity state."); });
    return () => { cancelled = true; };
  }, []);

  const post = useCallback(async (action) => {
    setBusyAction(action === "reset-identity" ? "reset" : "version");
    setError("");
    setFlash("");
    try {
      const res = await fetch(IDENTITY_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);
      return data;
    } finally {
      setBusyAction(null);
    }
  }, []);

  const handleReset = async () => {
    try {
      const data = await post("reset-identity");
      setState({ sessions: data.sessions, envDirs: data.envDirs, version: data.version });
      setConfirmingReset(false);
      setFlash(`Reset ${data.sessionsReset ?? 0} session(s) and rotated ${data.envDirsReset ?? 0} env dir(s). The next request mints fresh identities.`);
    } catch (e) {
      setConfirmingReset(false);
      setError(e?.message || "Reset failed.");
    }
  };

  const handleFetchVersion = async () => {
    try {
      const data = await post("fetch-version");
      if (data?.version) setState((prev) => ({ ...prev, version: data.version }));
    } catch (e) {
      setError(e?.message || "Couldn't fetch the latest OpenCode version.");
    }
  };

  const version = state?.version;
  const sessionsCached = state ? (state.sessions?.stable ?? 0) + (state.sessions?.translated ?? 0) : null;
  const checkedAt = formatChecked(version?.lastCheckedAt);
  const versionSource = !version
    ? ""
    : version.pinned
      ? `Pinned by OPENCODE_CLI_VERSION${checkedAt ? ` · checked ${checkedAt}` : ""}`
      : version.source === "live"
        ? `Live${checkedAt ? ` · checked ${checkedAt}` : ""}`
        : `Bundled fallback${checkedAt ? ` · checked ${checkedAt}` : " · not checked yet"}`;

  return (
    <Card>
      <div className="flex items-center gap-3 mb-4">
        <div className="inline-flex items-center justify-center w-10 h-10 rounded-full bg-green-500/10 text-green-500">
          <span className="material-symbols-outlined">terminal</span>
        </div>
        <div className="flex-1">
          <p className="text-sm font-medium">OpenCode Free identity</p>
          <p className="text-xs text-text-muted">
            Free-tier quota is keyed on the session and the synthesized project directory minted per client identity.
          </p>
        </div>
        {flash && <Badge variant="success" size="sm">Reset done</Badge>}
      </div>

      <div className="flex flex-col gap-2">
        <p className="text-sm">
          CLI version in User-Agent: <span className="font-medium">{version?.version || "…"}</span>
          {versionSource && <span className="text-text-muted"> ({versionSource})</span>}
        </p>
        <div>
          <Button
            size="sm"
            variant="secondary"
            icon="sync"
            onClick={handleFetchVersion}
            disabled={busyAction !== null || !!version?.pinned}
            title={version?.pinned ? "Pinned by OPENCODE_CLI_VERSION" : undefined}
          >
            {busyAction === "version" ? "Fetching…" : "Fetch latest version"}
          </Button>
        </div>
        <p className="text-xs text-text-muted">
          Normally refreshed automatically about every 12 hours. Fetching now uses the version for subsequent requests.
        </p>
      </div>

      <div className="flex flex-col gap-2 mt-5">
        <p className="text-sm">
          Cached now:{" "}
          <span className="font-medium">
            {sessionsCached === null ? "…" : `${sessionsCached} session(s), ${state?.envDirs ?? 0} env dir(s)`}
          </span>
        </p>
        <p className="text-xs text-text-muted">
          Resetting drops every cached session and rotates every synthesized directory on this server; the next request
          mints fresh ones. Sessions and directories supplied by clients are untouched, and an IP-based limit is not
          affected — use a proxy pool above for that.
        </p>
        {confirmingReset ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm">Rotate all OpenCode Free identities now?</span>
            <Button size="sm" variant="danger" onClick={handleReset} disabled={busyAction !== null}>
              {busyAction === "reset" ? "Resetting…" : "Yes, reset"}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirmingReset(false)} disabled={busyAction !== null}>
              Cancel
            </Button>
          </div>
        ) : (
          <div>
            <Button
              size="sm"
              variant="secondary"
              icon="refresh"
              onClick={() => setConfirmingReset(true)}
              disabled={busyAction !== null}
            >
              Reset session + env
            </Button>
          </div>
        )}
      </div>

      <div aria-live="polite">
        {flash && <p className="text-sm text-green-700 dark:text-green-400 mt-4">{flash}</p>}
        {error && <p className="text-sm text-red-600 dark:text-red-400 mt-4">{error}</p>}
      </div>
    </Card>
  );
}
