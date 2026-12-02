import { NextRequest, NextResponse } from "next/server";
import { logger } from "@/lib/logger";

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    
    logger.error({
      event: "client_error",
      message: "Client-side error reported",
      error: body.message,
      metadata: {
        stack: body.stack,
        digest: body.digest,
        url: body.url,
        userAgent: body.userAgent,
        type: body.type || "error",
      },
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    logger.error({
      event: "client_error_logging_failed",
      message: "Failed to log client error",
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json({ error: "Failed to log error" }, { status: 500 });
  }
}
