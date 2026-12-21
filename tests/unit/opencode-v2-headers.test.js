import { describe, expect, it } from "vitest";
import { buildOpencodeTraceHeaders, opencodeProjectId } from "../../open-sse/utils/opencodeFingerprint.js";
import { OpenCodeExecutor } from "../../open-sse/executors/opencode.js";
import { OpenCodeGoExecutor } from "../../open-sse/executors/opencode-go.js";
import { OpenCodeZenExecutor } from "../../open-sse/executors/opencode-zen.js";

describe("opencodeProjectId", () => {
  it("keeps global and 40-hex git commits verbatim", () => {
    expect(opencodeProjectId("global")).toBe("global");
    expect(opencodeProjectId(undefined)).toBe("global");
    const commit = "a".repeat(40);
    expect(opencodeProjectId(commit)).toBe(commit);
  });

  it("hashes paths and prj_* ids into stable 40-hex", () => {
    const hashed = opencodeProjectId("/home/user/project");
    expect(hashed).toMatch(/^[0-9a-f]{40}$/);
    expect(hashed).toBe(opencodeProjectId("/home/user/project"));
    expect(hashed).not.toBe(opencodeProjectId("/home/user/other"));
    expect(opencodeProjectId("prj_abc123")).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe("buildOpencodeTraceHeaders", () => {
  it("keeps one trace id per session and rotates the span per request", () => {
    const first = buildOpencodeTraceHeaders("ses_one");
    const second = buildOpencodeTraceHeaders("ses_one");
    const other = buildOpencodeTraceHeaders("ses_two");

    expect(first.b3).toMatch(/^[0-9a-f]{32}-[0-9a-f]{16}-1-[0-9a-f]{16}$/);
    expect(first.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(first.b3.slice(0, 32)).toBe(second.b3.slice(0, 32));
    expect(first.traceparent.slice(3, 35)).toBe(first.b3.slice(0, 32));
    expect(first.traceparent.slice(36, 52)).toBe(first.b3.slice(33, 49));
    expect(second.b3).not.toBe(first.b3);
    expect(other.b3.slice(0, 32)).not.toBe(first.b3.slice(0, 32));
  });
});

describe("OpenCode v2 trace and project headers", () => {
  it("attaches b3, traceparent and hashed project on the free lane", () => {
    const executor = new OpenCodeExecutor("opencode", {});
    const headers = executor.buildHeaders({
      connectionId: "trace-test",
      rawHeaders: { "x-opencode-project": "/workspace/app" },
    });
    const session = headers["x-opencode-session"];

    expect(headers.b3).toMatch(/^[0-9a-f]{32}-[0-9a-f]{16}-1-[0-9a-f]{16}$/);
    expect(headers.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(headers.b3.slice(0, 32)).toBe(headers.traceparent.slice(3, 35));
    expect(headers["x-opencode-project"]).toMatch(/^[0-9a-f]{40}$/);
    expect(headers["x-opencode-project"]).toBe(opencodeProjectId("/workspace/app"));
    expect(headers.b3.slice(0, 32)).toBe(buildOpencodeTraceHeaders(session).b3.slice(0, 32));
  });

  it("mirrors the v2 header set on the Go lane", () => {
    const executor = new OpenCodeGoExecutor();
    const credentials = {
      apiKey: "test-key",
      connectionId: "go-header-test",
      rawHeaders: { "x-opencode-project": "prj_test" },
      _opencodeGoSession: "ses_0123456789abcdef0123456789abcdef",
      runtimeTransport: {
        format: "openai",
        baseUrl: "https://opencode.ai/inference/go/openai/v1/chat/completions",
        auth: { combined: true, header: "Authorization", scheme: "bearer" },
      },
    };
    const headers = executor.buildHeaders(credentials, true);

    expect(headers["x-opencode-session"]).toBe("ses_0123456789abcdef0123456789abcdef");
    expect(headers["x-opencode-session-id"]).toBe(headers["x-opencode-session"]);
    expect(headers["x-session-affinity"]).toBe(headers["x-opencode-session"]);
    expect(headers["x-session-id"]).toBe(headers["x-opencode-session"]);
    expect(headers["x-opencode-client"]).toBe("cli");
    expect(headers["x-opencode-project"]).toMatch(/^[0-9a-f]{40}$/);
    expect(headers["User-Agent"]).toMatch(/^opencode\/latest\/\d+\.\d+\.\d+\/cli$/);
    expect(headers.b3).toMatch(/^[0-9a-f]{32}-/);
    expect(headers.traceparent).toMatch(/^00-[0-9a-f]{32}-/);
  });

  it("hashes non-conforming project ids on the Zen lane too", () => {
    const executor = new OpenCodeZenExecutor();
    const headers = executor.buildHeaders({
      apiKey: "sk-test",
      rawHeaders: { "x-opencode-project": "/home/user/project" },
    });
    expect(headers["x-opencode-project"]).toMatch(/^[0-9a-f]{40}$/);
  });
});
