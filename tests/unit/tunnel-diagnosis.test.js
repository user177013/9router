import net from "node:net";
import { describe, expect, it } from "vitest";
import {
  CAUSES,
  diagnoseBinaryMissing,
  diagnosePortInUse,
  diagnoseTorReadiness,
  diagnoseWarpReadiness,
  diagnoseWgcfFailure,
  findFreePorts,
  formatDiagnosis,
  parseTorLogBootstrap,
  probePort,
  summarizeDiagnosis,
  waitForPortFree,
} from "../../src/lib/network/tunnelDiagnosis.js";
import { parseBootstrapPhase, parseBootstrapProgress } from "../../src/lib/tor/control.js";
import { createWarpDiagnosticRecord } from "../../src/lib/warp/diagnostics.js";
import { createTorDiagnosticRecord } from "../../src/lib/tor/diagnostics.js";

function listenOn(port = 0) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

describe("probePort / waitForPortFree", () => {
  it("reports a bound port as in-use and a closed one as free", async () => {
    const server = await listenOn(0);
    const { port } = server.address();
    expect(await probePort(port)).toBe("in-use");
    await closeServer(server);
    expect(await probePort(port)).toBe("free");
  });

  it("waits for a just-released port instead of blaming the caller immediately", async () => {
    const server = await listenOn(0);
    const { port } = server.address();
    setTimeout(() => { server.close(); }, 150);
    expect(await waitForPortFree(port, { timeoutMs: 2000, intervalMs: 50 })).toBe("free");
  });

  it("returns unknown for an invalid port", async () => {
    expect(await probePort(0)).toBe("unknown");
    expect(await probePort("not-a-port")).toBe("unknown");
  });
});

describe("findFreePorts", () => {
  it("skips an occupied base port and returns a consecutive free pair", async () => {
    const server = await listenOn(0);
    const { port } = server.address();
    const pair = await findFreePorts(port, { count: 2 });
    expect(pair).not.toBeNull();
    expect(pair[0]).not.toBe(port);
    expect(pair[1]).toBe(pair[0] + 1);
    expect(await probePort(pair[0])).toBe("free");
    expect(await probePort(pair[1])).toBe("free");
    await closeServer(server);
  });
});

describe("WARP diagnosis", () => {
  it("names a port conflict with an actionable, recoverable remedy", () => {
    const diagnosis = diagnoseWarpReadiness({
      port: 42901,
      outcome: { ready: false, exited: true },
      exit: { code: 1, stderr: "listen tcp 127.0.0.1:42901: bind: address already in use" },
    });
    expect(diagnosis.cause).toBe(CAUSES.PORT_IN_USE);
    expect(diagnosis.recoverable).toBe(true);
    expect(diagnosis.action).toBe("relocate_port");
    expect(diagnosis.title).toContain("42901");
    expect(diagnosis.remedy).toMatch(/free port/i);
  });

  it("distinguishes a trace that answered with warp=off from a blocked tunnel", () => {
    const diagnosis = diagnoseWarpReadiness({
      port: 42901,
      outcome: { ready: false, exited: false, lastTrace: { ip: "1.2.3.4", warp: "off" } },
    });
    expect(diagnosis.cause).toBe(CAUSES.WARP_BLOCKED);
    expect(diagnosis.remedy).toMatch(/UDP 2408/);
    expect(diagnosis.action).toBe("regenerate_profile");
  });

  it("reports the failing trace request instead of a vague timeout", () => {
    const diagnosis = diagnoseWarpReadiness({
      port: 42901,
      outcome: { ready: false, lastError: { message: "connect ECONNREFUSED 127.0.0.1:42901", code: "ECONNREFUSED" } },
    });
    expect(diagnosis.cause).toBe(CAUSES.PROXY_UNAVAILABLE);
    expect(diagnosis.title).toMatch(/not accepting connections/i);
  });

  it("classifies wgcf network failures vs registration rejection vs profile errors", () => {
    expect(diagnoseWgcfFailure("register", "dial tcp: i/o timeout").cause).toBe(CAUSES.NETWORK_BLOCKED);
    expect(diagnoseWgcfFailure("register", "429 Too Many Requests").cause).toBe(CAUSES.REGISTRATION_FAILED);
    const profile = diagnoseWgcfFailure("generate", "malformed output");
    expect(profile.cause).toBe(CAUSES.PROFILE_INVALID);
    expect(profile.action).toBe("regenerate_profile");
  });

  it("points at the setup command when helper binaries are missing", () => {
    const diagnosis = diagnoseBinaryMissing("warp", { binDir: "/data/warp/bin", setupCommand: "9router warp setup" });
    expect(diagnosis.cause).toBe(CAUSES.BINARY_MISSING);
    expect(diagnosis.remedy).toContain("9router warp setup");
  });
});

describe("Tor diagnosis", () => {
  it("uses the bootstrap phase to name the stuck stage and its remedy", () => {
    const stage1 = diagnoseTorReadiness({
      proxyPort: 42911,
      controlPort: 42912,
      outcome: { ready: false, phase: { progress: 10, tag: "conn_done", summary: "Connected to a relay" } },
    });
    expect(stage1.cause).toBe(CAUSES.TOR_BLOCKED);
    expect(stage1.detail).toContain("10%");
    expect(stage1.context).toMatchObject({ progress: 10, tag: "conn_done" });

    const directory = diagnoseTorReadiness({
      proxyPort: 42911,
      controlPort: 42912,
      outcome: { ready: false, phase: { progress: 45, tag: "requesting_descriptors", summary: "Asking for relay descriptors" } },
    });
    expect(directory.cause).toBe(CAUSES.DIRECTORY_BLOCKED);

    const circuit = diagnoseTorReadiness({
      proxyPort: 42911,
      controlPort: 42912,
      outcome: { ready: false, phase: { progress: 80, tag: "ap_conn", summary: "Connecting to a relay to build circuits" } },
    });
    expect(circuit.cause).toBe(CAUSES.CIRCUIT_BLOCKED);
  });

  it("recognizes TLS interception from a Tor warning", () => {
    const diagnosis = diagnoseTorReadiness({
      proxyPort: 42911,
      controlPort: 42912,
      outcome: {
        ready: false,
        phase: { progress: 14, tag: "handshake", summary: "Handshaking with a relay", warning: "TLS error: certificate verify failed" },
      },
    });
    expect(diagnosis.cause).toBe(CAUSES.TLS_INTERCEPTED);
    expect(diagnosis.remedy).toMatch(/antivirus/i);
  });

  it("reports a spawn-level ENOENT as missing binaries", () => {
    const diagnosis = diagnoseTorReadiness({
      proxyPort: 42911,
      controlPort: 42912,
      outcome: { ready: false, exited: true },
      exit: { error: Object.assign(new Error("spawn tor ENOENT"), { code: "ENOENT" }), code: "ENOENT", signal: null },
    });
    expect(diagnosis.cause).toBe(CAUSES.BINARY_MISSING);
  });

  it("does not call a present tor binary missing when its config is rejected", () => {
    // Regression: a quoted Log path made tor exit with "Invalid argument" during
    // config validation, and the old ENOENT text matcher reported that as
    // "helper binaries are missing".
    const diagnosis = diagnoseTorReadiness({
      proxyPort: 42911,
      controlPort: 42912,
      outcome: { ready: false, exited: true },
      exit: {
        code: 1,
        signal: null,
        stderr: "[warn] Couldn't open file for 'Log notice file ...': Invalid argument\n[err] Reading config failed--see warnings above.",
      },
    });
    expect(diagnosis.cause).toBe(CAUSES.CHILD_EXITED);
    expect(diagnosis.detail).toContain("Invalid argument");
  });

  it("does not call a present tor binary missing when the control cookie is absent", () => {
    const diagnosis = diagnoseTorReadiness({
      proxyPort: 42911,
      controlPort: 42912,
      outcome: {
        ready: false,
        exited: false,
        lastError: Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }),
      },
    });
    expect(diagnosis.cause).toBe(CAUSES.CONTROL_FAILED);
  });

  it("detects a busy port from tor's own bind error and enables relocation", () => {
    const diagnosis = diagnoseTorReadiness({
      proxyPort: 42911,
      controlPort: 42912,
      outcome: { ready: false, exited: true },
      exit: { code: 1, stderr: "Could not bind to 127.0.0.1:42911: Address already in use. Is another Tor process running?" },
    });
    expect(diagnosis.cause).toBe(CAUSES.PORT_IN_USE);
    expect(diagnosis.action).toBe("relocate_port");
  });

  it("parses the bootstrap phase from tor.log when the control port never answered", () => {
    const log = [
      "Dec 30 00:00:01.000 [notice] Bootstrapped 5% (conn): Connecting to a relay",
      "Dec 30 00:00:05.000 [warn] Problem bootstrapping. Stuck at 5% (conn): Connecting to a relay. (Connection refused; reason=CONNECTREFUSED)",
    ].join("\n");
    const parsed = parseTorLogBootstrap(log);
    expect(parsed).toMatchObject({ progress: 5, tag: "conn", reason: "CONNECTREFUSED" });
    const diagnosis = diagnoseTorReadiness({
      proxyPort: 42911,
      controlPort: 42912,
      outcome: { ready: false, exited: false, phase: null },
      logTail: log,
    });
    expect(diagnosis.cause).toBe(CAUSES.TOR_BLOCKED);
  });
});

describe("Tor control bootstrap phase parsing", () => {
  it("extracts tag, summary, warning, and reason from a GETINFO reply", () => {
    const phase = parseBootstrapPhase([
      "250-status/bootstrap-phase=NOTICE BOOTSTRAP PROGRESS=45 TAG=requesting_descriptors SUMMARY=\"Asking for relay descriptors\" WARNING=\"slow network\" REASON=CONNECTREFUSED RECOMMENDATION=warn",
    ]);
    expect(phase).toMatchObject({
      progress: 45,
      tag: "requesting_descriptors",
      summary: "Asking for relay descriptors",
      warning: "slow network",
      reason: "CONNECTREFUSED",
      recommendation: "warn",
    });
    expect(parseBootstrapPhase(["250 OK"])).toBeNull();
    expect(parseBootstrapProgress(["250-status/bootstrap-phase=NOTICE BOOTSTRAP PROGRESS=45 TAG=conn"])).toBe(45);
  });
});

describe("diagnosis formatting and persistence", () => {
  it("formats a diagnosis as title plus detail and summarizes public fields", () => {
    const diagnosis = diagnosePortInUse("warp", [42901], { envVar: "WARP_PROXY_PORT" });
    expect(formatDiagnosis(diagnosis)).toContain("Port 42901");
    expect(summarizeDiagnosis(diagnosis)).toEqual({
      cause: CAUSES.PORT_IN_USE,
      title: diagnosis.title,
      detail: diagnosis.detail,
      remedy: diagnosis.remedy,
      recoverable: true,
    });
    expect(summarizeDiagnosis(null)).toBeNull();
  });

  it("persists diagnosis cause and remedy on WARP and Tor diagnostic records", () => {
    const diagnosis = diagnosePortInUse("tor", [42911, 42912]);
    const warpRecord = createWarpDiagnosticRecord("READINESS", new Error("not ready"), { port: 42901, diagnosis });
    const torRecord = createTorDiagnosticRecord("READINESS", new Error("not ready"), { port: 42912, diagnosis });
    expect(warpRecord.response.diagnosis).toMatchObject({ cause: CAUSES.PORT_IN_USE, recoverable: true });
    expect(torRecord.response.diagnosis.remedy).toMatch(/free port/i);
  });

  it("picks up a diagnosis attached to the error when no context block is passed", () => {
    const diagnosis = diagnosePortInUse("warp", [42901]);
    const error = new Error(formatDiagnosis(diagnosis));
    error.diagnosis = diagnosis;
    const record = createWarpDiagnosticRecord("READINESS", error, { port: 42901 });
    expect(record.response.error).toContain("Port 42901");
    expect(record.response.diagnosis.cause).toBe(CAUSES.PORT_IN_USE);
  });
});
