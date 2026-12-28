import { NextResponse } from "next/server";
import { hop } from "@/lib/tor";

// POST /api/tor/hop - manually rotate Tor circuits (SIGNAL NEWNYM)
export async function POST() {
  try {
    const result = await hop({ force: true });
    return NextResponse.json(result, { status: result.ok ? 200 : 503 });
  } catch (error) {
    console.log("Error hopping Tor:", error);
    return NextResponse.json({ ok: false, error: String(error?.message || error) }, { status: 500 });
  }
}
