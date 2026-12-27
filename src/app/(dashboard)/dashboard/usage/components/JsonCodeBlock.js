"use client";

import { useMemo } from "react";
import { cn } from "@/shared/utils/cn";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { decodeJsonStringLiteral, tokenizeJson } from "./jsonHighlight";

const TOKEN_CLASSES = {
  key: "text-blue-700 dark:text-sky-300",
  string: "text-emerald-700 dark:text-emerald-300",
  number: "text-amber-700 dark:text-amber-300",
  literal: "text-purple-700 dark:text-purple-300",
  punct: "text-text-muted",
};

/**
 * Pretty-printed JSON viewer with syntax colors, wrapped long lines and a copy
 * action. Displayed strings have \n escapes decoded so model output reads as
 * prose; the copy button still copies the exact JSON text.
 */
export default function JsonCodeBlock({ text, className }) {
  const { copied, copy } = useCopyToClipboard();
  const tokens = useMemo(() => tokenizeJson(text), [text]);
  const copyId = "json-code";
  const isCopied = copied === copyId;

  return (
    <div className={cn("relative", className)}>
      <pre className="max-h-[300px] max-w-full overflow-auto whitespace-pre-wrap break-words rounded-lg border border-black/5 bg-black/5 p-3 pr-12 font-mono text-xs leading-relaxed text-text-main dark:border-white/5 dark:bg-white/5 sm:p-4 sm:pr-12">
        <code>
          {tokens.map((token, index) => {
            if (!token.type) return token.text;
            const content = token.type === "key" || token.type === "string"
              ? decodeJsonStringLiteral(token.text)
              : token.text;
            return (
              <span key={index} className={TOKEN_CLASSES[token.type]}>
                {content}
              </span>
            );
          })}
        </code>
      </pre>
      <button
        type="button"
        onClick={() => copy(text, copyId)}
        aria-label="Copy JSON"
        title={isCopied ? "Copied" : "Copy JSON"}
        className="absolute right-2 top-2 inline-flex items-center gap-1 rounded-full border border-border bg-surface/85 px-2 py-1 text-[10px] font-medium text-text-muted backdrop-blur transition-colors hover:text-text-main"
      >
        <span className="material-symbols-outlined text-[14px]">{isCopied ? "check" : "content_copy"}</span>
        {isCopied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}
