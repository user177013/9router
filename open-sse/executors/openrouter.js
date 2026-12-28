import { DefaultExecutor } from "./default.js";
import { resolveOpenRouterRetryDelay } from "./openrouter429.js";

/**
 * OpenRouter executor — applies the shared OpenRouter-family 429 classifier.
 *
 * Also registered under Kilo Code and Kilo Gateway, which proxy OpenRouter's
 * chat endpoint and return the same 429 envelope. The provider id selects the
 * matching registry entry (base URL, auth hooks, token refresh).
 */
export class OpenRouterExecutor extends DefaultExecutor {
  constructor(provider = "openrouter") {
    super(provider);
  }

  /**
   * @param {Response} response – the upstream response (a 429, or a 5xx).
   * @param {number}   attempt  – 1-based in-place attempt number for this URL.
   * @param {number}   delayMs  – static delayMs from the registry retry entry.
   * @returns {Promise<number|false>}
   *   milliseconds to wait then retry, or false to veto in-place retry.
   */
  async computeRetryDelay(response, attempt, delayMs) {
    return resolveOpenRouterRetryDelay(response, delayMs);
  }
}
