"use client";

import { useMemo, useState } from "react";
import Badge from "@/shared/components/Badge";
import SegmentedControl from "@/shared/components/SegmentedControl";
import JsonCodeBlock from "./JsonCodeBlock";
import { parseProviderResponse } from "./providerResponse";

const FORMAT_LABELS = {
  openai: "OpenAI Chat",
  claude: "Claude Messages",
  responses: "Responses API",
  gemini: "Gemini",
  ollama: "Ollama",
  error: "Error frame",
};

const RAW_PRE_CLASS = "max-h-[300px] max-w-full overflow-auto rounded-lg border border-black/5 bg-black/5 p-3 font-mono text-xs text-text-main dark:border-white/5 dark:bg-white/5 sm:p-4";
const NOTICE_CLASS = "rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300";

/**
 * Renders the upstream provider response for the Request Details drawer.
 * Streams are collapsed into one JSON body by default; the original frame
 * text stays available through the Parsed/Raw switch.
 */
export default function ProviderResponseView({ providerResponse, fallbackModel }) {
  const view = useMemo(
    () => parseProviderResponse(providerResponse, { fallbackModel }),
    [providerResponse, fallbackModel]
  );
  const [viewMode, setViewMode] = useState("parsed");
  const hasParsed = view.parsed !== null && view.parsed !== undefined;
  const canToggle = view.kind === "stream" && hasParsed;
  const showParsed = hasParsed && (!canToggle || viewMode === "parsed");

  if (view.kind === "empty") {
    return <p className="text-sm text-text-muted">No provider response captured.</p>;
  }

  const formatLabel = view.format ? FORMAT_LABELS[view.format] || view.format : null;
  const parsedJson = hasParsed ? JSON.stringify(view.parsed, null, 2) : null;
  const truncation = view.truncation;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {view.kind === "stream" ? (
          <>
            <Badge variant="info" size="sm">SSE</Badge>
            {formatLabel && <Badge variant="default" size="sm">{formatLabel}</Badge>}
            <Badge variant={view.complete ? "success" : "warning"} size="sm">
              {view.complete ? "Complete" : "Partial"}
            </Badge>
            <span className="text-xs text-text-muted">
              {view.frames} {view.frames === 1 ? "chunk" : "chunks"}
            </span>
          </>
        ) : view.kind === "json" ? (
          <>
            <Badge variant="default" size="sm">JSON</Badge>
            {view.truncated && <Badge variant="warning" size="sm">Partial</Badge>}
          </>
        ) : (
          <Badge variant="default" size="sm">Text</Badge>
        )}

        {canToggle && (
          <div className="ml-auto">
            <SegmentedControl
              size="sm"
              ariaLabel="Provider response view"
              value={viewMode}
              onChange={setViewMode}
              options={[
                { value: "parsed", label: "Parsed" },
                { value: "raw", label: "Raw" },
              ]}
            />
          </div>
        )}
      </div>

      {truncation && (
        <p className={NOTICE_CLASS}>
          {truncation.kind === "capture" ? "Raw capture" : "Stored payload"} truncated — showing{" "}
          {truncation.shown.toLocaleString()} of {truncation.total.toLocaleString()} chars.
          {view.kind === "stream" && !view.complete && hasParsed ? " Parsed from the captured prefix." : ""}
        </p>
      )}

      {!truncation && view.kind === "stream" && !view.complete && (
        <p className={NOTICE_CLASS}>
          {hasParsed
            ? "Stream ended before a terminal frame — parsed from the captured prefix."
            : "Stream ended before a terminal frame."}
        </p>
      )}

      {showParsed ? (
        <JsonCodeBlock text={parsedJson} />
      ) : (
        <pre className={RAW_PRE_CLASS}>{view.body || view.raw}</pre>
      )}
    </div>
  );
}
