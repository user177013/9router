import { getAdapter } from "../driver.js";
import { redactReasoning, redactProviderStreamText } from "../../../../open-sse/utils/requestLogger.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { aggregateRequestHealth } from "@/shared/utils/healthStats.js";
import { usageStart } from "./usageRepo.js";

const DEFAULT_MAX_RECORDS = 10000;
const DEFAULT_BATCH_SIZE = 20;
const DEFAULT_FLUSH_INTERVAL_MS = 5000;
const DEFAULT_MAX_JSON_SIZE = 5 * 1024;
const CONFIG_CACHE_TTL_MS = 5000;

let cachedConfig = null;
let cachedConfigTs = 0;

async function getObservabilityConfig() {
  if (cachedConfig && (Date.now() - cachedConfigTs) < CONFIG_CACHE_TTL_MS) return cachedConfig;
  try {
    const { getSettings } = await import("./settingsRepo.js");
    const settings = await getSettings();
    // OBSERVABILITY_ENABLED=false is a deployment-level kill switch for
    // privacy-sensitive installs. ENABLE_REQUEST_LOGS is unrelated (raw file
    // logs) and must not silently disable DB recording via .env.example.
    const envKillSwitch = process.env.OBSERVABILITY_ENABLED === "false";
    const settingsFlag = typeof settings.enableObservability === "boolean"
      ? settings.enableObservability
      : true;

    cachedConfig = {
      enabled: envKillSwitch ? false : settingsFlag,
      maxRecords: settings.observabilityMaxRecords || parseInt(process.env.OBSERVABILITY_MAX_RECORDS || String(DEFAULT_MAX_RECORDS), 10),
      batchSize: settings.observabilityBatchSize || parseInt(process.env.OBSERVABILITY_BATCH_SIZE || String(DEFAULT_BATCH_SIZE), 10),
      flushIntervalMs: settings.observabilityFlushIntervalMs || parseInt(process.env.OBSERVABILITY_FLUSH_INTERVAL_MS || String(DEFAULT_FLUSH_INTERVAL_MS), 10),
      maxJsonSize: (settings.observabilityMaxJsonSize || parseInt(process.env.OBSERVABILITY_MAX_JSON_SIZE || "5", 10)) * 1024,
    };
  } catch {
    cachedConfig = {
      enabled: false,
      maxRecords: DEFAULT_MAX_RECORDS,
      batchSize: DEFAULT_BATCH_SIZE,
      flushIntervalMs: DEFAULT_FLUSH_INTERVAL_MS,
      maxJsonSize: DEFAULT_MAX_JSON_SIZE,
    };
  }
  cachedConfigTs = Date.now();
  return cachedConfig;
}

let writeBuffer = [];
let flushTimer = null;
let isFlushing = false;

function sanitizeHeaders(headers) {
  if (!headers || typeof headers !== "object") return {};
  const sensitiveKeys = ["authorization", "x-api-key", "cookie", "token", "api-key"];
  const sanitized = { ...headers };
  for (const key of Object.keys(sanitized)) {
    if (sensitiveKeys.some((s) => key.toLowerCase().includes(s))) delete sanitized[key];
  }
  return sanitized;
}

export const __test__ = { sanitizeHeaders };

function generateDetailId(model) {
  const timestamp = new Date().toISOString();
  const random = Math.random().toString(36).substring(2, 8);
  const modelPart = model ? model.replace(/[^a-zA-Z0-9-]/g, "-") : "unknown";
  return `${timestamp}-${random}-${modelPart}`;
}

// Pre-truncation preview keeps almost the whole size budget so an oversized
// payload is still inspectable (the old 200-char stub hid the model field and
// the first stream chunks).
function truncateField(obj, maxSize) {
  if (typeof obj === "string") {
    const safe = redactProviderStreamText(obj);
    if (safe.length > maxSize) {
      return `${safe.slice(0, maxSize)}\n[truncated: showing ${maxSize} of ${safe.length} chars]`;
    }
    return safe;
  }
  let redacted = false;
  const str = JSON.stringify(obj || {}, function (key, value) {
    const safe = redactReasoning.call(this, key, value);
    if (safe !== value) redacted = true;
    return safe;
  });
  if (str.length > maxSize) {
    const previewSize = Math.max(200, maxSize - 256);
    return { _truncated: true, _originalSize: str.length, _preview: str.substring(0, previewSize) };
  }
  return redacted ? JSON.parse(str) : obj || {};
}

async function flushToDatabase() {
  if (isFlushing) return;
  if (writeBuffer.length === 0) return;
  isFlushing = true;
  try {
    // Drain entire buffer (loop in case more pushed during await)
    while (writeBuffer.length > 0) {
      const items = writeBuffer.splice(0, writeBuffer.length);
      const db = await getAdapter();
      const config = await getObservabilityConfig();

      db.transaction(() => {
        for (const item of items) {
          if (!item.id) item.id = generateDetailId(item.model);
          if (!item.timestamp) item.timestamp = new Date().toISOString();
          if (item.request?.headers) item.request.headers = sanitizeHeaders(item.request.headers);

          const record = {
            id: item.id,
            provider: item.provider || null,
            model: item.model || null,
            actualModel: item.actualModel || null,
            connectionId: item.connectionId || null,
            timestamp: item.timestamp,
            status: item.status || null,
            latency: item.latency || {},
            tokens: item.tokens || {},
            request: truncateField(item.request, config.maxJsonSize),
            providerRequest: truncateField(item.providerRequest, config.maxJsonSize),
            providerResponse: truncateField(item.providerResponse, config.maxJsonSize),
            response: truncateField(item.response, config.maxJsonSize),
            pxpipe: item.pxpipe || undefined,
            // Deliberately NOT passed through truncateField: this is the small
            // routing/diagnostic record (attempt chain, egress identity, route
            // proof). Truncating it would defeat the point — it is what makes a
            // 429 → 200 flip attributable after the payload fields are cut.
            context: item.context || undefined,
          };

          db.run(
            `INSERT INTO requestDetails(id, timestamp, provider, model, connectionId, status, data) VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET timestamp = excluded.timestamp, provider = excluded.provider, model = excluded.model, connectionId = excluded.connectionId, status = excluded.status, data = excluded.data`,
            [record.id, record.timestamp, record.provider, record.model, record.connectionId, record.status, stringifyJson(record)]
          );
        }

        const cnt = db.get(`SELECT COUNT(*) as c FROM requestDetails`);
        if (cnt && cnt.c > config.maxRecords) {
          db.run(
            `DELETE FROM requestDetails WHERE id IN (SELECT id FROM requestDetails ORDER BY timestamp ASC LIMIT ?)`,
            [cnt.c - config.maxRecords]
          );
        }
      });
    }
  } catch (e) {
    console.error("[requestDetailsRepo] Batch write failed:", e);
  } finally {
    isFlushing = false;
  }
}

export async function saveRequestDetail(detail, { force = false } = {}) {
  const config = await getObservabilityConfig();
  if (!config.enabled && !force) {return;}

  writeBuffer.push(detail);

  // Trigger immediate flush if batch threshold reached.
  // flushToDatabase() drains entire buffer in a loop, so all pushes during await are persisted.
  if (writeBuffer.length >= config.batchSize) {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    flushToDatabase().catch((e) => console.error("[requestDetailsRepo] flush err:", e));
  } else if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushToDatabase().catch(() => {});
    }, config.flushIntervalMs);
  }
}

// A successful ("200") row is called empty when it produced no usage at all and
// its response carries only the placeholder the streaming handler writes for a
// stream that yielded nothing. Errors, aborts, in-flight streams, truncated
// payloads, and rows with real content/thinking stay visible under nonEmpty.
const EMPTY_SUCCESS_SQL = `
  status IN ('success', 'ok', 'completed')
  AND json_type(data, '$.response') = 'object'
  AND COALESCE(json_extract(data, '$.response._truncated'), 0) = 0
  AND COALESCE(json_extract(data, '$.tokens.prompt_tokens'), 0) = 0
  AND COALESCE(json_extract(data, '$.tokens.input_tokens'), 0) = 0
  AND COALESCE(json_extract(data, '$.tokens.cached_tokens'), 0) = 0
  AND COALESCE(json_extract(data, '$.tokens.cache_read_input_tokens'), 0) = 0
  AND COALESCE(json_extract(data, '$.tokens.completion_tokens'), 0) = 0
  AND COALESCE(json_extract(data, '$.tokens.output_tokens'), 0) = 0
  AND COALESCE(json_extract(data, '$.tokens.cache_creation_input_tokens'), 0) = 0
  AND COALESCE(TRIM(json_extract(data, '$.response.content')), '') IN ('', '[Empty streaming response]', '[No content]')
  AND COALESCE(TRIM(json_extract(data, '$.response.thinking')), '') = ''
  AND COALESCE(TRIM(json_extract(data, '$.response.error')), '') = ''
`;

// Nested CASE guarantees json_extract never runs on malformed JSON, regardless
// of how the query planner orders predicates. Corrupt rows stay visible.
const NON_EMPTY_SQL = `(CASE WHEN json_valid(data) THEN (CASE WHEN ${EMPTY_SUCCESS_SQL} THEN 0 ELSE 1 END) ELSE 1 END) = 1`;

/**
 * Paginated request-detail log, newest first.
 *
 * Preconditions: page >= 1; pageSize >= 1; startDate/endDate (when given) are
 *   valid date strings; nonEmpty (when true) excludes empty-success rows;
 *   requestId (when given) selects every attempt of one client request.
 * Postconditions: returns { details, pagination } with totalItems counting the
 *   filtered rows and details holding parsed data columns for the page.
 * Errors: invalid date strings throw RangeError from toISOString(); the API
 *   route catches that and returns 500.
 */
export async function getRequestDetails(filter = {}) {
  const db = await getAdapter();
  const conds = [];
  const params = [];

  if (filter.provider) { conds.push("provider = ?"); params.push(filter.provider); }
  if (filter.model) { conds.push("model = ?"); params.push(filter.model); }
  if (filter.connectionId) { conds.push("connectionId = ?"); params.push(filter.connectionId); }
  if (filter.status) { conds.push("status = ?"); params.push(filter.status); }
  if (filter.startDate) { conds.push("timestamp >= ?"); params.push(new Date(filter.startDate).toISOString()); }
  if (filter.endDate) { conds.push("timestamp <= ?"); params.push(new Date(filter.endDate).toISOString()); }
  if (filter.nonEmpty) { conds.push(NON_EMPTY_SQL); }
  // Pull every attempt of one client request (account fallback, WARP/Tor hop)
  // regardless of the date window: the chain is only useful as a whole. The
  // CASE wrapper mirrors NON_EMPTY_SQL — SQLite does not guarantee AND
  // short-circuiting, so json_extract must never see a malformed row.
  if (filter.requestId) {
    conds.push("(CASE WHEN json_valid(data) THEN json_extract(data, '$.context.requestId') ELSE NULL END) = ?");
    params.push(filter.requestId);
  }

  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const cntRow = db.get(`SELECT COUNT(*) as c FROM requestDetails ${where}`, params);
  const totalItems = cntRow ? cntRow.c : 0;

  const page = filter.page || 1;
  const pageSize = filter.pageSize || 50;
  const totalPages = Math.ceil(totalItems / pageSize);
  const offset = (page - 1) * pageSize;

  const rows = db.all(
    `SELECT data FROM requestDetails ${where} ORDER BY timestamp DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset]
  );
  const details = rows.map((r) => parseJson(r.data, {}));

  return {
    details,
    pagination: { page, pageSize, totalItems, totalPages, hasNext: page < totalPages, hasPrev: page > 1 },
  };
}

/**
 * Whether request-detail recording is currently active and its retention cap.
 * Postconditions: reflects the same cached config the write path uses, so the
 * dashboard can explain an empty health view instead of rendering "100% healthy".
 */
export async function getObservabilityStatus() {
  const config = await getObservabilityConfig();
  return {
    enabled: config.enabled,
    maxRecords: config.maxRecords,
    batchSize: config.batchSize,
    flushIntervalMs: config.flushIntervalMs,
    envKillSwitch: process.env.OBSERVABILITY_ENABLED === "false",
  };
}

/**
 * Aggregate request health for the Usage → Health view.
 *
 * Preconditions: period is one of the dashboard periods ("today", "24h", "7d",
 *   "30d", "60d", "all"); provider/model filters are optional exact matches.
 * Postconditions: returns aggregateRequestHealth() output over the retained,
 *   non-WARP requestDetails rows, with a window describing the honest coverage
 *   actually available (records are count-capped, not time-capped).
 * @param {{period?: string, provider?: string|null, model?: string|null}} [options]
 */
export async function getRequestHealth({ period = "7d", provider = null, model = null } = {}) {
  const db = await getAdapter();
  const config = await getObservabilityConfig();
  const maxRecords = config.maxRecords || DEFAULT_MAX_RECORDS;
  const periodStart = usageStart(period) || null;

  // Overall retained window (unfiltered) so the UI can state coverage even when
  // a provider/model filter narrows the rows below.
  const baseWhere = "provider IS NOT NULL AND provider != 'warp' AND provider != 'tor'";
  const windowRow = db.get(
    `SELECT MIN(timestamp) AS minTs, MAX(timestamp) AS maxTs, COUNT(*) AS count FROM requestDetails WHERE ${baseWhere}`
  );

  const conds = [baseWhere];
  const params = [];
  if (provider) { conds.push("provider = ?"); params.push(provider); }
  if (model) { conds.push("model = ?"); params.push(model); }
  if (periodStart) { conds.push("timestamp >= ?"); params.push(periodStart); }
  const where = conds.join(" AND ");

  const inPeriodRow = db.get(`SELECT COUNT(*) AS count FROM requestDetails WHERE ${where}`, params);
  const inPeriod = inPeriodRow ? inPeriodRow.count : 0;

  // Cap the scan at the retention limit; the table is pruned to the same cap on
  // flush, so exceeding it means the cap was lowered while rows were still pending.
  const rows = db.all(
    `SELECT timestamp, provider, model, status,
            CASE WHEN json_valid(data) THEN json_extract(data, '$.response.status') ELSE NULL END AS statusCode,
            CASE WHEN json_valid(data) THEN json_extract(data, '$.response.error') ELSE NULL END AS errorText,
            CASE WHEN json_valid(data) THEN json_extract(data, '$.latency.total') ELSE NULL END AS latencyMs
     FROM requestDetails
     WHERE ${where}
     ORDER BY timestamp DESC
     LIMIT ?`,
    [...params, maxRecords + 1]
  );
  const scanLimitHit = rows.length > maxRecords;
  const scanned = scanLimitHit ? rows.slice(0, maxRecords) : rows;

  const health = aggregateRequestHealth(scanned, {
    period,
    window: {
      from: windowRow?.minTs || null,
      to: windowRow?.maxTs || null,
      count: windowRow?.count || 0,
      capped: (windowRow?.count || 0) >= maxRecords,
      maxRecords,
      periodStart,
      inPeriod,
      scanned: scanned.length,
      scanLimitHit,
    },
    recording: {
      enabled: config.enabled,
      maxRecords,
      envKillSwitch: process.env.OBSERVABILITY_ENABLED === "false",
    },
  });

  return health;
}

export async function getDistinctProviders() {
  const db = await getAdapter();
  const rows = db.all(`SELECT DISTINCT provider FROM requestDetails WHERE provider IS NOT NULL ORDER BY provider ASC`);
  return rows.map((r) => r.provider);
}

export async function getRequestDetailById(id) {
  const db = await getAdapter();
  const row = db.get(`SELECT data FROM requestDetails WHERE id = ?`, [id]);
  return row ? parseJson(row.data, null) : null;
}

const _shutdownHandler = async () => {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  if (writeBuffer.length > 0) await flushToDatabase();
};

function ensureShutdownHandler() {
  process.off("beforeExit", _shutdownHandler);
  process.off("SIGINT", _shutdownHandler);
  process.off("SIGTERM", _shutdownHandler);
  process.off("exit", _shutdownHandler);

  process.on("beforeExit", _shutdownHandler);
  process.on("SIGINT", _shutdownHandler);
  process.on("SIGTERM", _shutdownHandler);
  process.on("exit", _shutdownHandler);
}

ensureShutdownHandler();
