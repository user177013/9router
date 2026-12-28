import { NextResponse } from "next/server";
import { reconnect } from "@/lib/tor";

// POST /api/tor/reconnect - restart the tor daemon on demand
export async function POST() {
  try {
    const result = await reconnect();
    return NextResponse.json(result, { status: result.ok ? 200 : 503 });
  } catch (error) {
    console.log("Error reconnecting Tor:", error);
    return NextResponse.json({ ok: false, error: String(error?.message || error) }, { status: 500 });
  }
}
