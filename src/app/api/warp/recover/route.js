import { NextResponse } from "next/server";
import { recover } from "@/lib/warp";

// POST /api/warp/recover - diagnose and auto-recover the WARP tunnel
export async function POST() {
  try {
    const result = await recover();
    return NextResponse.json(result, { status: result.ok ? 200 : 503 });
  } catch (error) {
    console.log("Error recovering WARP:", error);
    return NextResponse.json({ ok: false, error: String(error?.message || error) }, { status: 500 });
  }
}
