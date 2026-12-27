"use client";

import { useCallback, useEffect, useState } from "react";
import PropTypes from "prop-types";
import Card from "./Card";
import Select from "./Select";
import Badge from "./Badge";
import Button from "./Button";

const NONE_PROXY_POOL_VALUE = "__none__";
const STRATEGIES = [
  { value: "none", label: "None (single pool)" },
  { value: "round-robin", label: "Round-robin" },
  { value: "random", label: "Random" },
];

export default function NoAuthProxyCard({ providerId, title, description, variant = "no-auth" }) {
  const isKeyless = variant === "keyless";
  const [proxyPools, setProxyPools] = useState([]);
  const [proxyPoolId, setProxyPoolId] = useState(NONE_PROXY_POOL_VALUE);
  const [rotateStrategy, setRotateStrategy] = useState("none");
  const [saving, setSaving] = useState(false);
  const [savedFlash, setSavedFlash] = useState(false);
  const [health, setHealth] = useState(null);
  const [checking, setChecking] = useState(!isKeyless);

  // Live reachability for providers with an external endpoint (SearXNG).
  // "No authentication required" says nothing about whether the service is up.
  const checkHealth = useCallback(async (force = false) => {
    if (isKeyless) return;
    setChecking(true);
    try {
      const url = `/api/media-providers/web-status?provider=${encodeURIComponent(providerId)}`;
      const res = await fetch(url, { method: force ? "POST" : "GET", cache: "no-store" });
      if (res.ok) {
        const data = await res.json();
        setHealth(data.statuses?.[providerId] || null);
      }
    } catch {
      /* keep previous status */
    } finally {
      setChecking(false);
    }
  }, [providerId, isKeyless]);

  useEffect(() => {
    checkHealth(false);
  }, [checkHealth]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      fetch("/api/proxy-pools?isActive=true", { cache: "no-store" }).then((r) => r.ok ? r.json() : { proxyPools: [] }),
      fetch("/api/settings", { cache: "no-store" }).then((r) => r.ok ? r.json() : {}),
    ]).then(([poolData, settingsData]) => {
      if (cancelled) return;
      setProxyPools(poolData.proxyPools || []);
      const override = (settingsData.providerStrategies || {})[providerId] || {};
      setProxyPoolId(override.proxyPoolId || NONE_PROXY_POOL_VALUE);
      setRotateStrategy(override.rotateStrategy || "none");
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [providerId]);

  const save = useCallback(async (poolId, strategy) => {
    setSaving(true);
    try {
      const res = await fetch("/api/settings", { cache: "no-store" });
      const data = res.ok ? await res.json() : {};
      const current = data.providerStrategies || {};
      const override = { ...(current[providerId] || {}) };
      if (poolId === NONE_PROXY_POOL_VALUE) delete override.proxyPoolId;
      else override.proxyPoolId = poolId;
      if (strategy === "none") delete override.rotateStrategy;
      else override.rotateStrategy = strategy;
      const updated = { ...current };
      if (Object.keys(override).length === 0) delete updated[providerId];
      else updated[providerId] = override;
      await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerStrategies: updated }),
      });
      setSavedFlash(true);
      setTimeout(() => setSavedFlash(false), 1500);
    } catch (e) {
      console.log("Save proxy config error:", e);
    } finally {
      setSaving(false);
    }
  }, [providerId]);

  const handlePoolChange = (newPoolId) => {
    setProxyPoolId(newPoolId);
    save(newPoolId, rotateStrategy);
  };

  const handleStrategyChange = (newStrategy) => {
    setRotateStrategy(newStrategy);
    save(proxyPoolId, newStrategy);
  };

  const canRotate = proxyPools.length >= 2;
  const isRotation = rotateStrategy !== "none";

  const reachable = health?.ok === true;
  const unreachable = health && !health.ok;
  const heading = title || (isKeyless ? "Keyless access" : "No authentication required");
  const defaultDescription = isKeyless
    ? "Optionally route keyless requests through a proxy pool to bypass IP-based limits."
    : "Optionally route requests through a proxy pool to bypass IP-based limits.";

  return (
    <Card>
      <div className="flex items-center gap-3 mb-4">
        <div className={`inline-flex items-center justify-center w-10 h-10 rounded-full ${unreachable ? "bg-red-500/10 text-red-500" : "bg-green-500/10 text-green-500"}`}>
          <span className="material-symbols-outlined text-[20px]">{unreachable ? "link_off" : isKeyless ? "vpn_key" : "lock_open"}</span>
        </div>
        <div className="flex-1">
          <div className="flex items-center gap-2">
            <p className="text-sm font-medium">{heading}</p>
            {checking && !health && <Badge variant="default" size="sm">Checking…</Badge>}
            {reachable && <Badge variant="success" size="sm" dot>Reachable</Badge>}
            {unreachable && <Badge variant="error" size="sm" dot>Unreachable</Badge>}
          </div>
          <p className="text-xs text-text-muted">
            {unreachable
              ? (health.hint || health.message || "The configured endpoint did not answer.")
              : (description || defaultDescription)}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {savedFlash && <Badge variant="success" size="sm">Saved</Badge>}
          {health && (
            <Button size="xs" variant="secondary" icon="refresh" onClick={() => checkHealth(true)} loading={checking}>
              Recheck
            </Button>
          )}
        </div>
      </div>
      {unreachable && health.code && (
        <p className="text-xs text-text-muted mb-3 font-mono">Error: {health.code}</p>
      )}
      {unreachable && health.error === "json_disabled" && (
        <p className="text-xs text-text-muted mb-3">
          Add <code className="font-mono">json</code> under <code className="font-mono">search.formats</code> in the SearXNG <code className="font-mono">settings.yml</code>, then restart SearXNG.
        </p>
      )}
      {unreachable && providerId === "searxng" && health.error !== "json_disabled" && (
        <p className="text-xs text-text-muted mb-3">
          SearXNG is an external service; 9Router does not start or restart it. Run it with a restart policy (e.g. <code className="font-mono">docker run -d --restart unless-stopped -p 8888:8080 searxng/searxng</code>) or point <code className="font-mono">SEARXNG_URL</code> at a running instance.
        </p>
      )}

      <Select
        label="Proxy Pool"
        value={proxyPoolId}
        onChange={(e) => handlePoolChange(e.target.value)}
        disabled={saving || isRotation}
        options={[
          { value: NONE_PROXY_POOL_VALUE, label: "None (direct)" },
          ...proxyPools.map((pool) => ({ value: pool.id, label: pool.name })),
        ]}
        hint={isRotation ? "Pool selector is ignored when rotation is active — all active pools are used." : undefined}
      />

      <div className="flex flex-col gap-2 mt-4">
        <label className="text-sm font-medium text-text-main">Rotation Strategy</label>
        <select
          value={rotateStrategy}
          onChange={(e) => handleStrategyChange(e.target.value)}
          disabled={saving}
          className="py-2 px-3 text-sm text-text-main bg-white dark:bg-white/5 border border-black/10 dark:border-white/10 rounded-md focus:ring-1 focus:ring-primary/30 focus:border-primary/50 focus:outline-none transition-all disabled:opacity-50"
        >
          {STRATEGIES.map((s) => (
            <option key={s.value} value={s.value} disabled={s.value !== "none" && !canRotate}>
              {s.label}
            </option>
          ))}
        </select>
        <p className="text-xs text-text-muted">
          {!canRotate
            ? `Need at least 2 active proxy pools for rotation.`
            : isRotation
              ? rotateStrategy === "round-robin"
                ? `Rotating through all ${proxyPools.length} active pools in order. State is in-memory (resets on restart).`
                : `Picking a random pool from ${proxyPools.length} active pools each request.`
              : `Uses the selected pool above. Set to Round-robin or Random to rotate across all active pools.`}
        </p>
      </div>
    </Card>
  );
}

NoAuthProxyCard.propTypes = {
  providerId: PropTypes.string.isRequired,
  title: PropTypes.string,
  description: PropTypes.string,
  variant: PropTypes.oneOf(["no-auth", "keyless"]),
};
