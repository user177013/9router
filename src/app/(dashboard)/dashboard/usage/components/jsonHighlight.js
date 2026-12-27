// Tokenizer for pretty-printed JSON. Returns flat tokens so the React view can
// color keys/strings/numbers without dangerouslySetInnerHTML, and decodes JSON
// string escapes so multi-line model output reads as prose.

const TOKEN_RE = /("(?:\\.|[^"\\])*")(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b|([{}[\],:])/g;

/**
 * Split JSON text into typed tokens for syntax coloring.
 * Preconditions: text is a string (valid JSON is not required — previews of
 *   truncated payloads are tokenized too).
 * Postconditions: returns tokens covering the whole input in order; tokens with
 *   type null are whitespace/unrecognized text and rendered unstyled.
 */
export function tokenizeJson(text) {
  if (typeof text !== "string" || text.length === 0) return [];
  const tokens = [];
  let cursor = 0;
  TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = TOKEN_RE.exec(text)) !== null) {
    if (match.index > cursor) {
      tokens.push({ text: text.slice(cursor, match.index), type: null });
    }
    const [full, stringLit, colon, num, literal, punct] = match;
    if (stringLit && colon) {
      tokens.push({ text: stringLit, type: "key" });
      tokens.push({ text: colon, type: "punct" });
    } else if (stringLit) {
      tokens.push({ text: stringLit, type: "string" });
    } else if (num) {
      tokens.push({ text: num, type: "number" });
    } else if (literal) {
      tokens.push({ text: literal, type: "literal" });
    } else if (punct) {
      tokens.push({ text: punct, type: "punct" });
    } else {
      tokens.push({ text: full, type: null });
    }
    cursor = match.index + full.length;
  }
  if (cursor < text.length) {
    tokens.push({ text: text.slice(cursor), type: null });
  }
  return tokens;
}

const SIMPLE_ESCAPES = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "",
  f: "",
  n: "\n",
  r: "",
  t: "\t",
};

/**
 * Decode JSON string escapes for display so multi-line content reads as prose
 * instead of a single line full of \n. Display-only: copy still uses raw JSON.
 * Preconditions: literal is a quoted JSON string literal (or any text).
 * Postconditions: returns the literal with surrounding quotes and decodable
 *   escapes resolved; malformed escapes are left as-is.
 */
function decodeEscapes(inner) {
  return inner.replace(/\\(u[0-9a-fA-F]{4}|["\\/bfnrt])/g, (match, escape) => {
    if (escape.length === 5 && escape[0] === "u") {
      const code = parseInt(escape.slice(1), 16);
      return code >= 0x20 ? String.fromCharCode(code) : match;
    }
    return SIMPLE_ESCAPES[escape] ?? match;
  });
}

export function decodeJsonStringLiteral(literal) {
  if (typeof literal !== "string" || literal.length < 2) return literal;
  const quote = literal[0];
  if ((quote !== '"' && quote !== "'") || literal[literal.length - 1] !== quote) return literal;
  return `${quote}${decodeEscapes(literal.slice(1, -1))}${quote}`;
}

/**
 * Decode a JSON string literal that was cut before its closing quote (legacy
 * `_preview` stubs of truncated string payloads). The leading quote is dropped.
 * Preconditions: text starts with a double quote.
 * Postconditions: returns the decoded text without the opening/closing quotes.
 */
export function decodePartialJsonString(text) {
  if (typeof text !== "string") return "";
  const inner = text.startsWith('"') ? text.slice(1) : text;
  return decodeEscapes(inner);
}
