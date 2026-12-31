const http = require("http");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { pathToFileURL } = require("url");

const origCreate = http.createServer.bind(http);

// Per-process secret proving x-9r-real-ip was stamped below rather than sent by the client.
// A bare `next start` / `next dev` never loads this file, so it cannot produce a matching
// header even though the env var is inherited by child processes. Named like x-9r-cli-token
// so the request-detail header sanitizer redacts it too.
const PEER_TOKEN = crypto.randomBytes(24).toString("hex");
process.env.NINEROUTER_PEER_TOKEN = PEER_TOKEN;

// --- IP access control -------------------------------------------------------
// Gates every request by its unspoofable client IP. Loopback is always
// permitted so the CLI's own dashboard connection never self-blocks.
// Set ACCESS_ALLOWLIST to "0.0.0.0/0" (or "*") to disable filtering.
const DEFAULT_ACCESS_ALLOWLIST = "127.0.0.1,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16";

function buildAccessRules() {
  const raw = (process.env.ACCESS_ALLOWLIST || "").trim() || DEFAULT_ACCESS_ALLOWLIST;
  const entries = raw.split(",").map((e) => e.trim()).filter(Boolean);
  if (entries.some((e) => e === "*" || e === "0.0.0.0/0" || e === "::/0")) {
    return { allowAll: true };
  }
  const rules = [];
  for (const entry of entries) {
    const m = entry.match(/^(\d+\.\d+\.\d+\.\d+)(?:\/(\d+))?$/);
    if (!m) continue;
    const maskBits = m[2] !== undefined ? parseInt(m[2], 10) : 32;
    const mask = maskBits === 0 ? 0 : (0xFFFFFFFF << (32 - maskBits)) >>> 0;
    const oct = m[1].split(".").map(Number);
    const prefix = (((oct[0] << 24) | (oct[1] << 16) | (oct[2] << 8) | oct[3]) & mask) >>> 0;
    rules.push({ prefix, mask });
  }
  return { rules };
}

function isIpAllowed(ip, access) {
  if (ip === "127.0.0.1" || ip === "::1") return true;
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  if (access.allowAll) return true;
  const octets = ip.split(".").map(Number);
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n))) return false;
  const addr = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
  // >>> 0 keeps the masked value unsigned; without it, ranges whose high bit is
  // set (192.168.x.x, 172.16-31.x.x) compare as negative int32 vs the unsigned
  // prefix stored by buildAccessRules and never match.
  return access.rules.some((r) => ((addr & r.mask) >>> 0) === r.prefix);
}

let _accessControl;
function getAccessControl() {
  if (!_accessControl) _accessControl = buildAccessRules();
  return _accessControl;
}
module.exports = { buildAccessRules, isIpAllowed, getAccessControl, DEFAULT_ACCESS_ALLOWLIST };

let backgroundRefreshStarted = false;

function startBackgroundTokenRefreshFromCustomServer() {
  if (backgroundRefreshStarted) return;
  backgroundRefreshStarted = true;
  // Prefer source path (repo / standalone that still has src). Fail-open if missing
  // — initializeApp also starts the same scheduler when the Next app boots.
  const modPath = path.join(__dirname, "src", "sse", "services", "backgroundTokenRefresh.js");
  import(pathToFileURL(modPath).href)
    .then((m) => {
      try {
        m.startBackgroundTokenRefresh();
      } catch (e) {
        console.error("[BackgroundTokenRefresh] start failed:", e && e.message ? e.message : e);
      }
      const stop = () => {
        try {
          m.stopBackgroundTokenRefresh();
        } catch {
          /* ignore */
        }
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    })
    .catch((e) => {
      // Expected in published CLI standalone (src/ not on disk). App bootstrap covers it.
      if (process.env.DEBUG_BACKGROUND_TOKEN_REFRESH) {
        console.error("[BackgroundTokenRefresh] import failed:", e && e.message ? e.message : e);
      }
    });
}

// Strip framework control headers before Next.js sees HTTP or upgrade requests.
function sanitizeRequest(req) {
  const { headers } = req;
  delete headers["x-prerender-revalidate"];
  delete headers["x-prerender-revalidate-if-generated"];
  delete headers["x-middleware-subrequest"];

  const socketIp = req.socket?.remoteAddress || "";
  const isLoopbackProxy = socketIp === "127.0.0.1" || socketIp === "::1" || socketIp === "::ffff:127.0.0.1";
  const viaProxy = !!(headers["x-forwarded-for"] || headers["x-real-ip"]);
  if (!isLoopbackProxy || viaProxy) delete headers["x-9r-cli-token"];
  return { socketIp, isLoopbackProxy, viaProxy };
}

// Wrap Next standalone HTTP server: derive client IP from the TCP socket
// (unspoofable) and strip client-supplied forwarding headers so downstream
// rate-limiting keys on the real peer address instead of attacker-controlled XFF.
http.createServer = (...args) => {
  const handler = args.find((a) => typeof a === "function");
  const rest = args.filter((a) => typeof a !== "function");
  if (!handler) return origCreate(...args);
  const wrapped = (req, res) => {
    const { socketIp, isLoopbackProxy, viaProxy } = sanitizeRequest(req);
    const xff = req.headers["x-forwarded-for"];
    const xRealIp = req.headers["x-real-ip"];
    // Trust forwarding headers only when the TCP peer is a local reverse proxy.
    // Direct/public sockets remain keyed by the unspoofable peer address.
    const proxyIp = xRealIp || (xff ? String(xff).split(",")[0].trim() : "");
    const ip = isLoopbackProxy && proxyIp ? proxyIp : socketIp;
    delete req.headers["x-9r-real-ip"];
    delete req.headers["x-forwarded-for"];
    delete req.headers["x-9r-via-proxy"];
    delete req.headers["x-9r-peer-token"];
    req.headers["x-9r-real-ip"] = ip;
    req.headers["x-9r-peer-token"] = PEER_TOKEN;
    if (viaProxy) req.headers["x-9r-via-proxy"] = "1";

    const access = getAccessControl();
    if (!isIpAllowed(ip, access)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("403 Forbidden: client IP " + (ip || "unknown") + " not in access allowlist.");
      return;
    }
    return handler(req, res);
  };
  const server = origCreate(...rest, wrapped);
  server.once("listening", () => {
    startBackgroundTokenRefreshFromCustomServer();
  });
  const origEmit = server.emit;
  // JBR 25 sends h2c upgrades that the HTTP/1.1 server would otherwise close.
  server.emit = function (event, ...eventArgs) {
    const [req, socket, head] = eventArgs;
    if (event === "upgrade") sanitizeRequest(req);
    if (event !== "upgrade" || String(req.headers.upgrade || "").toLowerCase() !== "h2c") {
      return origEmit.call(this, event, ...eventArgs);
    }

    const contentLength = Number(req.headers["content-length"] || 0);
    if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
      socket.destroy();
      return true;
    }
    const chunks = [head];
    let received = head.length;
    const serve = () => {
      // Replay the upgraded request through the existing HTTP/1.1 handler.
      const replay = new http.IncomingMessage(socket);
      Object.assign(replay, { method: req.method, url: req.url, headers: req.headers, complete: true });
      if (received) replay.push(Buffer.concat(chunks, received).subarray(0, contentLength));
      replay.push(null);
      const res = new http.ServerResponse(replay);
      res.shouldKeepAlive = false;
      res.assignSocket(socket);
      res.once("finish", () => socket.end());
      Promise.resolve().then(() => wrapped(replay, res)).catch((error) => {
        console.error("Failed to downgrade h2c request", error);
        socket.destroy();
      });
    };
    if (received >= contentLength) serve();
    else {
      socket.on("data", function readBody(chunk) {
        chunks.push(chunk);
        received += chunk.length;
        if (received < contentLength) return;
        socket.off("data", readBody);
        serve();
      });
      socket.resume();
    }
    delete req.headers.upgrade;
    delete req.headers["http2-settings"];
    req.headers.connection = "close";
    return true;
  };
  return server;
};

if (require.main === module) {
  const standalone = path.join(__dirname, "server.js");
  if (fs.existsSync(standalone)) {
    require(standalone);
  } else {
    // Repo checkout has no standalone build next to us. `next start` builds its HTTP
    // server in-process, so the wrapper above still sanitizes every request.
    const nextBin = require.resolve("next/dist/bin/next");
    process.argv = [process.argv[0], nextBin, "start", ...process.argv.slice(2)];
    require(nextBin);
  }
}
