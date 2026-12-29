import { NextResponse } from "next/server";
import { getRequestDetails } from "@/lib/usageDb";

/**
 * GET /api/usage/request-details
 * Query parameters: page, pageSize (1-100), provider, model, connectionId, status, startDate, endDate, nonEmpty, requestId
 */
export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    
    const pageRaw = parseInt(searchParams.get("page"));
    const page = Number.isNaN(pageRaw) ? 1 : pageRaw;
    const pageSizeRaw = parseInt(searchParams.get("pageSize"));
    const pageSize = Number.isNaN(pageSizeRaw) ? 20 : pageSizeRaw;
    const provider = searchParams.get("provider");
    const model = searchParams.get("model");
    const connectionId = searchParams.get("connectionId");
    const status = searchParams.get("status");
    const startDate = searchParams.get("startDate");
    const endDate = searchParams.get("endDate");
    const nonEmpty = searchParams.get("nonEmpty");
    const requestId = searchParams.get("requestId");
    
    if (page < 1) {
      return NextResponse.json(
        { error: "Page must be >= 1" },
        { status: 400 }
      );
    }
    
    if (pageSize < 1 || pageSize > 100) {
      return NextResponse.json(
        { error: "PageSize must be between 1 and 100" },
        { status: 400 }
      );
    }
    
    const filter = {
      page,
      pageSize
    };
    
    if (provider) filter.provider = provider;
    if (model) filter.model = model;
    if (connectionId) filter.connectionId = connectionId;
    if (requestId) filter.requestId = requestId;
    if (status) filter.status = status;
    if (startDate) filter.startDate = startDate;
    if (endDate) filter.endDate = endDate;
    if (nonEmpty === "1" || nonEmpty === "true") filter.nonEmpty = true;
    
    const result = await getRequestDetails(filter);

    // Full payload visibility is the default (debugging-friendly). Set
    // REDACT_REQUEST_PAYLOADS=true to re-enable the v0.5.59 hard redaction
    // that replaced request/providerRequest/providerResponse/response with
    // { redacted: true } before returning to the dashboard.
    const shouldRedact = process.env.REDACT_REQUEST_PAYLOADS === "true";

    let details = result.details || [];
    if (shouldRedact) {
      details = details.map((d) => {
        const redacted = { ...d };
        for (const key of ["request", "providerRequest", "providerResponse", "response"]) {
          if (redacted[key] !== undefined) {
            redacted[key] = { redacted: true };
          }
        }
        return redacted;
      });
    }

    return NextResponse.json({ ...result, details });
  } catch (error) {
    console.error("[API] Failed to get request details:", error);
    return NextResponse.json(
      { error: "Failed to fetch request details" },
      { status: 500 }
    );
  }
}
