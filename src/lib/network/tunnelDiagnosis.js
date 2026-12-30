// Root-cause diagnosis and remedy catalogue for the child-process tunnel
// engines (WARP, Tor).
//
// Both engines used to collapse every startup failure into one vague readiness
// timeout ("port in use? network blocked?"). This module turns the evidence the
// engines already hold — port probes, child exit codes/stderr, Tor bootstrap
// phases, trace probe results — into a concrete cause, a plain-language remedy
// for non-technical users, and a recovery action the engine can execute itself.
import net from "node:net";

export const CAUSES = Object.freeze({
  PORT_IN_USE: "port_in_use",
  PERMISSION: "permission",
  BINARY_MISSING: "binary_missing",
  REGISTRATION_FAILED: "registration_failed",
  PROFILE_INVALID: "profile_invalid",
  WARP_BLOCKED: "warp_blocked",
  NETWORK_BLOCKED: "network_blocked",
  PROXY_UNAVAILABLE: "proxy_unavailable",
  TOR_BLOCKED: "tor_blocked",
  TLS_INTERCEPTED: "tls_intercepted",
  DIRECTORY_BLOCKED: "directory_blocked",
  CIRCUIT_BLOCKED: "circuit_blocked",
  CONTROL_FAILED: "control_failed",
  CHILD_EXITED: "child_exited",
  TIMEOUT: "timeout",
  UNKNOWN: "unknown",
});

const ENGINE_NAME = { warp: "WARP", tor: "Tor" };

// Windows reports a reserved/excluded port range as "forbidden by its access
// permissions"; Go's net.Listen reports busy ports as "bind: ... in use".
const PORT_IN_USE_RE = /address already in use|is another tor process running|could not bind|only one usage of each socket address|forbidden by its access permissions|\bEADDRINUSE\b|bind:.*in use/i;
const PERMISSION_RE = /permission denied|operation not permitted|access is denied|\bEACCES\b|\bEPERM\b/i;
const NETWORK_ERROR_RE = /dial tcp|no such host|i\/o timeout|timeout|deadline exceeded|network is unreachable|connection refused|connection reset|\bECONNREFUSED\b|\bECONNRESET\b|\bETIMEDOUT\b|\bEOF\b|tls:|x509|certificate|proxyconnect/i;
const TOR_TLS_HINT_RE = /tls|certificate|ssl|handshake.*fail|intercept/i;

const TOR_STAGE1_TAGS = new Set([
  "starting", "conn_pt", "conn_done_pt", "conn_proxy", "conn_done_proxy",
  "conn", "conn_done", "conn_dir",
]);
const TOR_TLS_TAGS = new Set(["handshake", "handshake_dir"]);
const TOR_DIRECTORY_TAGS = new Set([
  "onehop_create", "requesting_status", "loading_status", "loading_keys",
  "requesting_descriptors", "loading_descriptors", "enough_dirinfo",
]);
const TOR_CIRCUIT_TAGS = new Set([
  "conn_or", "handshake_or", "circuit_create", "ap_conn", "ap_conn_done",
  "ap_handshake", "ap_handshake_done", "ap_conn_pt", "ap_conn_done_pt",
  "ap_conn_proxy", "ap_conn_done_proxy",
]);

function engineName(engine) {
  return ENGINE_NAME[engine] || String(engine || "Tunnel");
}

function trimText(value, max = 200) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function lastLogLine(text) {
  const lines = String(text || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.length > 0 ? lines[lines.length - 1] : "";
}

function diagnosis(engine, cause, fields = {}) {
  const record = {
    engine,
    cause,
    title: fields.title || "",
    detail: fields.detail || "",
    remedy: fields.remedy || "",
    recoverable: fields.recoverable === true,
    action: fields.action || null,
    at: new Date().toISOString(),
  };
  if (fields.context) record.context = fields.context;
  return record;
}

/**
 * Collapse a diagnosis into a single log/error line.
 *
 * Preconditions: `diagnosis` may be null or a record built by this module.
 * Postconditions: returns a non-empty string; title only when detail is empty.
 */
export function formatDiagnosis(diagnosis) {
  if (!diagnosis) return "Unknown tunnel failure";
  const title = String(diagnosis.title || diagnosis.cause || "Unknown tunnel failure");
  return diagnosis.detail ? `${title}: ${diagnosis.detail}` : title;
}

/**
 * Strip a diagnosis down to the fields worth persisting in request details and
 * showing in the dashboard.
 *
 * Preconditions: `diagnosis` may be any value.
 * Postconditions: returns the five public fields, or null for non-objects.
 */
export function summarizeDiagnosis(diagnosis) {
  if (!diagnosis || typeof diagnosis !== "object") return null;
  return {
    cause: diagnosis.cause || CAUSES.UNKNOWN,
    title: diagnosis.title || "",
    detail: diagnosis.detail || "",
    remedy: diagnosis.remedy || "",
    recoverable: diagnosis.recoverable === true,
  };
}

/**
 * Attach a diagnosis record to an Error so callers that only catch the error
 * can still present the cause and remedy.
 *
 * Preconditions: `error` is an Error (or any object); `diagnosis` is a record.
 * Postconditions: returns `error` with `error.diagnosis` set.
 */
export function withDiagnosis(error, diagnosis) {
  if (error && typeof error === "object") error.diagnosis = diagnosis;
  return error;
}

/**
 * Build an Error whose message is the formatted diagnosis and which carries
 * the diagnosis record itself.
 */
export function diagnosisError(diagnosis) {
  return withDiagnosis(new Error(formatDiagnosis(diagnosis)), diagnosis);
}

/**
 * Test whether a local TCP port can be bound.
 *
 * Preconditions: `port` should be an integer 1-65535; anything else resolves
 *   "unknown" without touching the network.
 * Postconditions: resolves "free" when a loopback listener binds and closes the
 *   port, "in-use" on EADDRINUSE, "permission" on EACCES/EPERM, and "unknown"
 *   on any other error or timeout. Never rejects.
 * Side effects: briefly binds and closes a 127.0.0.1 TCP listener.
 */
export function probePort(port, { host = "127.0.0.1", timeoutMs = 1000 } = {}) {
  return new Promise((resolve) => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      resolve("unknown");
      return;
    }
    const server = net.createServer();
    let settled = false;
    let listening = false;
    const finish = (state) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (listening) {
        try { server.close(); } catch { /* already closing */ }
      }
      resolve(state);
    };
    const timer = setTimeout(() => finish("unknown"), timeoutMs);
    server.once("error", (error) => {
      const code = String(error?.code || "").toUpperCase();
      if (code === "EADDRINUSE") finish("in-use");
      else if (code === "EACCES" || code === "EPERM") finish("permission");
      else finish("unknown");
    });
    server.once("listening", () => {
      listening = true;
      finish("free");
    });
    try {
      server.listen({ port, host, exclusive: true });
    } catch {
      finish("unknown");
    }
  });
}

/**
 * Probe a port until it is free, a permission error appears, or the deadline
 * passes. Lets a just-killed stale child finish releasing its socket before a
 * busy port is blamed on a foreign process.
 *
 * Preconditions: `port` is an integer; timeout/interval are positive.
 * Postconditions: resolves the last `probePort` state ("free", "in-use",
 *   "permission", or "unknown"). Never rejects.
 * Side effects: repeated loopback bind/close probes while waiting.
 */
export async function waitForPortFree(port, { timeoutMs = 2500, intervalMs = 150, host = "127.0.0.1" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let state = await probePort(port, { host });
  while (state !== "free" && state !== "permission" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    state = await probePort(port, { host });
  }
  return state;
}

/**
 * Find `count` consecutive free loopback ports.
 *
 * Preconditions: `startPort` is a preferred base port; `exclude` lists ports
 *   that must not be returned (e.g. the slot currently serving traffic).
 * Postconditions: resolves an array of `count` consecutive free ports (the
 *   first one at the returned base), or null when neither the sequential scan
 *   from `startPort` nor the random fallback found a free block. Never rejects.
 * Side effects: binds and closes candidate ports while probing.
 */
export async function findFreePorts(startPort, {
  count = 1,
  exclude = [],
  host = "127.0.0.1",
  sequentialAttempts = 24,
  randomAttempts = 32,
} = {}) {
  const blocked = new Set(exclude.filter((p) => Number.isInteger(p)));
  const isFree = async (base) => {
    if (!Number.isInteger(base) || base < 1025 || base + count - 1 > 65535) return false;
    for (let offset = 0; offset < count; offset += 1) {
      const port = base + offset;
      if (blocked.has(port)) return false;
      if (await probePort(port, { host }) !== "free") return false;
    }
    return true;
  };
  for (let attempt = 0; attempt < sequentialAttempts; attempt += 1) {
    const base = startPort + attempt * count;
    if (base + count - 1 > 65535) break;
    if (await isFree(base)) return Array.from({ length: count }, (_, offset) => base + offset);
  }
  for (let attempt = 0; attempt < randomAttempts; attempt += 1) {
    const base = 45000 + Math.floor(Math.random() * (60000 - 45000));
    if (await isFree(base)) return Array.from({ length: count }, (_, offset) => base + offset);
  }
  return null;
}

/**
 * Diagnosis for a busy local port.
 *
 * Postconditions: returns a recoverable record whose action is
 *   "relocate_port" so the engine can move itself off the conflict.
 */
export function diagnosePortInUse(engine, ports, { envVar, controlEnvVar } = {}) {
  const portText = ports.join(" and ");
  const isTor = engine === "tor";
  const envHint = isTor
    ? `${envVar || "TOR_PROXY_PORT"} / ${controlEnvVar || "TOR_CONTROL_PORT"}`
    : (envVar || `${String(engine).toUpperCase()}_PROXY_PORT`);
  const detail = isTor
    ? `Another program is already listening on 127.0.0.1:${portText}. Tor needs both its proxy port and control port free.`
    : `Another program is already listening on 127.0.0.1:${portText}. wireproxy could not bind the local WARP proxy port.`;
  const remedy = isTor
    ? `9Router can move Tor to a free port pair automatically. To keep the current ports, close the program using them or set ${envHint}.`
    : `9Router can move the WARP tunnel to a free port automatically. To keep the current port, close the program using it or set ${envHint}.`;
  return diagnosis(engine, CAUSES.PORT_IN_USE, {
    title: `Port ${ports[0]} is already in use`,
    detail,
    remedy,
    recoverable: true,
    action: "relocate_port",
  });
}

/**
 * Diagnosis for an OS-level bind refusal (EACCES/EPERM).
 */
export function diagnosePermission(engine, port) {
  return diagnosis(engine, CAUSES.PERMISSION, {
    title: `Permission denied binding port ${port}`,
    detail: `The operating system blocked ${engineName(engine)} from listening on 127.0.0.1:${port}.`,
    remedy: "Run 9Router as your normal user (not a restricted service account) or change the tunnel port to one the system allows, then click Retry fix.",
    recoverable: false,
    action: null,
  });
}

/**
 * Diagnosis for missing tunnel helper binaries.
 *
 * Preconditions: `installError` is the auto-install failure text when there was
 *   one (optional).
 */
export function diagnoseBinaryMissing(engine, { binDir, setupCommand, envVars, installError } = {}) {
  const what = engine === "tor" ? "The Tor daemon" : "wgcf and wireproxy";
  const detail = `${what} could not be found in ${binDir || "the 9Router data folder"}${installError ? ` and automatic download failed (${trimText(installError, 200)})` : ""}.`;
  const remedy = `Check the internet connection, then click Retry fix so 9Router downloads the helpers again. You can also run \`${setupCommand || "9router setup"}\` in a terminal on this machine${envVars ? ` (or set ${envVars})` : ""}.`;
  return diagnosis(engine, CAUSES.BINARY_MISSING, {
    title: `${engineName(engine)} helper binaries are missing`,
    detail,
    remedy,
    recoverable: true,
    action: "reinstall",
  });
}

/**
 * Classify a wgcf failure into network-blocked vs registration-rejected vs
 * profile-invalid, each with its own remedy.
 *
 * Preconditions: `stage` is "register" or "generate"; `errorText` is wgcf's
 *   captured output (may be empty).
 */
export function diagnoseWgcfFailure(stage, errorText) {
  const text = trimText(errorText, 300) || "unknown error";
  if (stage === "generate") {
    return diagnosis("warp", CAUSES.PROFILE_INVALID, {
      title: "WARP profile could not be generated",
      detail: `wgcf could not rebuild the WireGuard profile (${text}).`,
      remedy: "9Router will rebuild the WARP profile and retry. If it still fails, click Retry fix or run `9router warp setup` to reinstall the helpers.",
      recoverable: true,
      action: "regenerate_profile",
    });
  }
  if (NETWORK_ERROR_RE.test(text)) {
    return diagnosis("warp", CAUSES.NETWORK_BLOCKED, {
      title: "Cloudflare WARP registration server is unreachable",
      detail: `wgcf could not reach Cloudflare (${text}). A firewall, VPN, DNS filter or offline connection is blocking it.`,
      remedy: "Check the internet connection, turn off any VPN or DNS/HTTPS filter for 9Router, then click Retry fix.",
      recoverable: true,
      action: "restart",
    });
  }
  return diagnosis("warp", CAUSES.REGISTRATION_FAILED, {
    title: "Cloudflare rejected the WARP registration",
    detail: `wgcf register failed: ${text}`,
    remedy: "This is usually temporary or rate-limited. Wait a minute and click Retry fix; if it keeps failing, this network may block Cloudflare WARP.",
    recoverable: true,
    action: "restart",
  });
}

// True when the child could not be launched at all (Node reports ENOENT on
// spawn). A running child that merely complains about a missing file, or a
// missing control cookie discovered by the readiness probe, is a different
// failure and must keep its own diagnosis.
function isSpawnMissing(exit) {
  return exit?.error?.code === "ENOENT";
}

function errorInfo(error) {
  let current = error;
  let code = null;
  let statusCode = null;
  let message = "";
  for (let depth = 0; current && depth < 5; depth += 1) {
    const text = typeof current === "string" ? current : current.message;
    if (text && !message) message = String(text);
    if (!code && current.code) code = String(current.code).toUpperCase();
    if (!statusCode && current.statusCode) statusCode = current.statusCode;
    current = typeof current === "object" ? current.cause : null;
  }
  return { code, statusCode, summary: trimText(message, 200) || "no error detail" };
}

/**
 * Build a diagnosis from a WARP startup/readiness failure.
 *
 * Preconditions: `outcome` is waitReady()'s result ({ ready, exited, lastError,
 *   lastTrace }); `exit` is the wireproxy child exit record when the child died.
 * Postconditions: always returns a diagnosis record; only falls back to the
 *   generic timeout cause when no evidence was observed.
 */
export function diagnoseWarpReadiness({ port, timeoutSeconds = 25, outcome = {}, exit = null } = {}) {
  const stderr = [exit?.stderr, exit?.error?.message, outcome?.lastError?.message]
    .filter(Boolean)
    .join("\n");
  if (PERMISSION_RE.test(stderr)) return diagnosePermission("warp", port);
  if (PORT_IN_USE_RE.test(stderr)) return diagnosePortInUse("warp", [port], { envVar: "WARP_PROXY_PORT" });
  if (isSpawnMissing(exit)) {
    return diagnoseBinaryMissing("warp", {
      binDir: "the 9Router data folder",
      setupCommand: "9router warp setup",
      envVars: "WARP_WGCF_PATH / WARP_WIREPROXY_PATH",
    });
  }

  if (exit || outcome?.exited) {
    const code = exit?.code ?? exit?.error?.code ?? null;
    const signal = exit?.signal ?? null;
    const exitDetail = exit?.stderr || exit?.error?.message
      ? ` Last output: ${trimText(exit.stderr || exit.error.message, 200)}`
      : "";
    return diagnosis("warp", CAUSES.CHILD_EXITED, {
      title: "wireproxy exited during startup",
      detail: `The WARP proxy process exited (${code !== null ? `code ${code}` : "no exit code"}${signal ? `, signal ${signal}` : ""}) before the tunnel was ready.${exitDetail}`,
      remedy: "9Router will restart it automatically. If it keeps exiting, run `9router warp setup` to reinstall the helpers and check that antivirus did not quarantine wireproxy.exe.",
      recoverable: true,
      action: "restart",
    });
  }

  const probeError = outcome?.lastError || null;
  if (probeError) {
    const info = errorInfo(probeError);
    if (info.code === "ECONNREFUSED") {
      return diagnosis("warp", CAUSES.PROXY_UNAVAILABLE, {
        title: "The WARP proxy is not accepting connections",
        detail: `wireproxy did not open 127.0.0.1:${port}. Its process may be stuck, or a firewall/antivirus is blocking local connections to it.`,
        remedy: "Click Retry fix to restart the tunnel. If it persists, allow wireproxy.exe through your firewall and antivirus.",
        recoverable: true,
        action: "restart",
      });
    }
    const causeText = info.statusCode
      ? `the Cloudflare trace request through the WireGuard tunnel returned HTTP ${info.statusCode}`
      : `the Cloudflare trace request through the WireGuard tunnel failed (${info.summary})`;
    return diagnosis("warp", CAUSES.NETWORK_BLOCKED, {
      title: "WARP tunnel could not carry traffic",
      detail: `The local proxy started, but ${causeText}. WARP needs outbound UDP 2408, which firewalls, VPNs and some ISPs block.`,
      remedy: "Allow outbound UDP 2408 (and 500/4500) for 9Router, turn off any VPN or firewall that blocks WARP, then click Retry fix.",
      recoverable: true,
      action: "restart",
    });
  }

  const trace = outcome?.lastTrace || null;
  if (trace) {
    return diagnosis("warp", CAUSES.WARP_BLOCKED, {
      title: "Traffic is not leaving through Cloudflare WARP",
      detail: `The local proxy answered, but Cloudflare reported this connection is not using WARP (warp=${trace.warp || "off"}). The WireGuard handshake usually fails when UDP 2408 is blocked, or when the WARP profile is stale.`,
      remedy: "Click Retry fix to rebuild the WARP profile and retry. If it still happens, allow outbound UDP 2408 in your firewall or ISP — some VPNs and networks block WARP.",
      recoverable: true,
      action: "regenerate_profile",
    });
  }

  return diagnosis("warp", CAUSES.TIMEOUT, {
    title: `WARP tunnel did not become ready within ${timeoutSeconds}s`,
    detail: "wireproxy started but the readiness probe never saw WARP come up, and no specific error was reported.",
    remedy: "Click Retry fix to restart the tunnel. If it keeps timing out, check your internet connection and firewall.",
    recoverable: true,
    action: "restart",
  });
}

function phaseContext(phase) {
  return {
    progress: Number.isFinite(phase.progress) ? phase.progress : null,
    tag: phase.tag || null,
    summary: phase.summary || null,
    warning: phase.warning || null,
    reason: phase.reason || null,
  };
}

function diagnoseTorPhase(phase) {
  const progress = Number.isFinite(phase.progress) ? phase.progress : null;
  const tag = String(phase.tag || "").toLowerCase();
  const summary = phase.summary || "";
  const warning = phase.warning || "";
  const reason = phase.reason || "";
  const stuck = progress !== null ? `Tor stalled at ${progress}%` : "Tor stalled";
  const contextText = [summary, warning].filter(Boolean).join(" — ");
  const context = phaseContext(phase);

  let kind = null;
  if (TOR_TLS_TAGS.has(tag) || TOR_TLS_HINT_RE.test(`${summary} ${warning} ${reason}`)) kind = "tls";
  else if (TOR_STAGE1_TAGS.has(tag)) kind = "stage1";
  else if (TOR_DIRECTORY_TAGS.has(tag)) kind = "directory";
  else if (TOR_CIRCUIT_TAGS.has(tag)) kind = "circuit";
  else if (progress !== null) {
    if (progress < 15) kind = "stage1";
    else if (progress < 75) kind = "directory";
    else kind = "circuit";
  }

  if (kind === "tls") {
    return diagnosis("tor", CAUSES.TLS_INTERCEPTED, {
      title: "A firewall or antivirus is intercepting Tor's encrypted connection",
      detail: `${stuck} while handshaking with the Tor network${contextText ? ` (${contextText})` : ""}. TLS inspection by a firewall or antivirus is the usual cause.`,
      remedy: "Allow tor.exe through your firewall and turn off HTTPS/TLS scanning (web shield) in your antivirus, then click Retry fix.",
      recoverable: true,
      action: "reconnect",
      context,
    });
  }
  if (kind === "directory") {
    return diagnosis("tor", CAUSES.DIRECTORY_BLOCKED, {
      title: "Tor cannot download the Tor network directory",
      detail: `${stuck} — ${summary || "loading the network directory"}. Tor reached a relay but directory downloads are blocked or very slow.${warning ? ` (${warning})` : ""}`,
      remedy: "Click Retry fix to reconnect. If it keeps stalling at this step, your network is filtering Tor traffic or the connection is too slow.",
      recoverable: true,
      action: "reconnect",
      context,
    });
  }
  if (kind === "circuit") {
    return diagnosis("tor", CAUSES.CIRCUIT_BLOCKED, {
      title: "Tor cannot build a circuit through the Tor network",
      detail: `${stuck} — ${summary || "building a circuit"}. Tor downloaded the directory but entry guards are likely blocked on this network.${warning ? ` (${warning})` : ""}`,
      remedy: "Click Retry fix to try new guards. If it keeps failing, this network blocks Tor relays — try another network.",
      recoverable: true,
      action: "reconnect",
      context,
    });
  }
  return diagnosis("tor", CAUSES.TOR_BLOCKED, {
    title: "Tor cannot reach the Tor network",
    detail: `${stuck} — ${summary || "connecting to a relay"}. Outbound connections to Tor relays are blocked or filtered, or the internet is offline.${warning ? ` (${warning})` : ""}`,
    remedy: "Check the internet connection. If this network (office, school, ISP) blocks Tor, try another network or disable the VPN/firewall blocking tor.exe, then click Retry fix.",
    recoverable: true,
    action: "reconnect",
    context,
  });
}

/**
 * Extract the latest bootstrap phase from a Tor notice log.
 *
 * Preconditions: `logTail` is raw text from tor.log (may be empty).
 * Postconditions: returns the last { progress, tag, summary, warning, reason,
 *   recommendation } seen in "Bootstrapped N% (tag): ..." or "Problem
 *   bootstrapping. Stuck at N% (tag): ..." lines, or null when none exist.
 */
export function parseTorLogBootstrap(logTail) {
  let latest = null;
  for (const line of String(logTail || "").split(/\r?\n/)) {
    const problem = /Problem bootstrapping\.\s*Stuck at (\d+)% \(([^)]+)\):\s*(.*?)\.\s*\((.*)\)\s*$/i.exec(line);
    if (problem) {
      const tail = problem[4];
      const reason = /reason=([A-Z_]+)/i.exec(tail);
      // Tor logs "(<hint>; <reason detail>; count=N)" — keep the stable reason
      // tag when present so the classified cause matches the control-port path.
      latest = {
        progress: Number(problem[1]),
        tag: problem[2].trim(),
        summary: problem[3].trim(),
        warning: null,
        reason: reason ? reason[1].toUpperCase() : (tail.split(";")[0] || "").trim() || null,
        recommendation: null,
      };
      continue;
    }
    const boot = /Bootstrapped (\d+)% \(([^)]+)\):\s*(.*)$/i.exec(line);
    if (boot) {
      latest = {
        progress: Number(boot[1]),
        tag: boot[2].trim(),
        summary: boot[3].trim(),
        warning: null,
        reason: null,
        recommendation: null,
      };
    }
  }
  return latest;
}

/**
 * Build a diagnosis from a Tor startup/readiness failure.
 *
 * Preconditions: `outcome` is waitReady()'s result ({ ready, exited, lastError,
 *   phase }); `exit` is the tor child exit record when it died; `logTail` is
 *   the current run's tor.log text.
 * Postconditions: always returns a diagnosis record, preferring the bootstrap
 *   phase (most precise) over a generic timeout.
 */
export function diagnoseTorReadiness({
  proxyPort,
  controlPort,
  timeoutSeconds = 60,
  outcome = {},
  exit = null,
  logTail = "",
} = {}) {
  const stderr = [exit?.stderr, exit?.error?.message, outcome?.lastError?.message]
    .filter(Boolean)
    .join("\n");
  const combined = [stderr, logTail].filter(Boolean).join("\n");
  if (PERMISSION_RE.test(combined)) {
    return diagnosePermission("tor", proxyPort);
  }
  if (PORT_IN_USE_RE.test(combined)) {
    return diagnosePortInUse("tor", [proxyPort, controlPort], {
      envVar: "TOR_PROXY_PORT",
      controlEnvVar: "TOR_CONTROL_PORT",
    });
  }
  // Only a spawn-level ENOENT means the daemon is absent. Text matching on
  // stderr misfires when a present tor binary reports its own missing file
  // (torrc, log, control cookie).
  if (isSpawnMissing(exit)) {
    return diagnoseBinaryMissing("tor", {
      binDir: "the 9Router data folder",
      setupCommand: "9router tor setup",
      envVars: "TOR_BIN_PATH",
    });
  }

  const logHint = trimText(lastLogLine(logTail), 200);

  if (exit || outcome?.exited) {
    const code = exit?.code ?? exit?.error?.code ?? null;
    const signal = exit?.signal ?? null;
    const exitDetail = stderr
      ? ` Error: ${trimText(stderr, 200)}`
      : logHint
        ? ` Last log: ${logHint}`
        : "";
    return diagnosis("tor", CAUSES.CHILD_EXITED, {
      title: "Tor exited during startup",
      detail: `The Tor process exited (${code !== null ? `code ${code}` : "no exit code"}${signal ? `, signal ${signal}` : ""}) before it finished starting.${exitDetail}`,
      remedy: "9Router will restart it once automatically. If it keeps exiting, run `9router tor setup` to reinstall the daemon and check antivirus/firewall quarantine.",
      recoverable: true,
      action: "reconnect",
    });
  }

  const phase = outcome?.phase || parseTorLogBootstrap(logTail);
  if (phase && (Number.isFinite(phase.progress) ? phase.progress < 100 : Boolean(phase.tag))) {
    return diagnoseTorPhase(phase);
  }

  if (outcome?.lastError) {
    const info = errorInfo(outcome.lastError);
    return diagnosis("tor", CAUSES.CONTROL_FAILED, {
      title: "Tor control port is not responding",
      detail: `Tor did not answer on its control port 127.0.0.1:${controlPort} (${info.summary}).${logHint ? ` Last log: ${logHint}` : ""}`,
      remedy: `Click Retry fix to restart Tor. If it persists, another Tor instance may be using port ${controlPort} — close it or set TOR_CONTROL_PORT.`,
      recoverable: true,
      action: "reconnect",
    });
  }

  return diagnosis("tor", CAUSES.TIMEOUT, {
    title: `Tor did not become ready within ${timeoutSeconds}s`,
    detail: `Tor was still starting after ${timeoutSeconds}s and did not report a bootstrap phase.${logHint ? ` Last log: ${logHint}` : ""}`,
    remedy: "Click Retry fix to reconnect. If it keeps timing out, check your internet connection and firewall.",
    recoverable: true,
    action: "reconnect",
  });
}
