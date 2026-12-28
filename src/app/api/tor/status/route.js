import { NextResponse } from "next/server";
import { getStatus } from "@/lib/tor";

// GET /api/tor/status - Tor hop engine state
export async function GET() {
  try {
    return NextResponse.json({ status: getStatus() });
  } catch (error) {
    console.log("Error fetching Tor status:", error);
    return NextResponse.json({ error: "Failed to fetch Tor status" }, { status: 500 });
  }
}
