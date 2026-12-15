import { NextResponse } from "next/server";
import { resetOpencodeSessions, opencodeSessionCounts } from "open-sse/executors/opencode.js";
import { resetSyntheticEnvDirs, syntheticEnvDirCount } from "open-sse/utils/opencodeFingerprint.js";
import { getOpencodeCliVersionState, refreshOpencodeCliVersion } from "open-sse/utils/opencodeCliVersion.js";

// Manual controls for the OpenCode Free lane only: its quota is keyed on the
// minted session ids and the synthesized <env> project dir, both in-memory
// per identity in this process. Automatic rotation on quota rejection stays
// in the executor; this route is the operator-triggered equivalent. GET
// reports current caches + CLI version without any network lookup; POST
// { action: "reset-identity" } rotates both, { action: "fetch-version" }
// forces the version poller now instead of waiting out its ~12h cadence.

function identityState() {
  return {
    sessions: opencodeSessionCounts(),
    envDirs: syntheticEnvDirCount(),
    version: getOpencodeCliVersionState(),
  };
}

async function providerIdFrom(params) {
  const { id } = await params;
  return id === "opencode" ? id : null;
}

export async function GET(request, { params }) {
  if (!(await providerIdFrom(params))) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  return NextResponse.json(identityState());
}

export async function POST(request, { params }) {
  try {
    if (!(await providerIdFrom(params))) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    const body = await request.json().catch(() => ({}));
    if (body?.action === "reset-identity") {
      const sessionsReset = resetOpencodeSessions();
      const envDirsReset = resetSyntheticEnvDirs();
      return NextResponse.json({ sessionsReset, envDirsReset, ...identityState() });
    }
    if (body?.action === "fetch-version") {
      await refreshOpencodeCliVersion();
      return NextResponse.json({ version: getOpencodeCliVersionState() });
    }
    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  } catch (error) {
    console.log("OpenCode identity action error:", error);
    return NextResponse.json({ error: "OpenCode identity action failed" }, { status: 500 });
  }
}
