import { NextResponse, type NextRequest } from "next/server";
import { isAuthorizedCron } from "@/lib/cron-auth";
import { logger } from "@/lib/logger";
import { purgeExpiredTombstones, RETENTION_MS } from "@/lib/retention";

export async function GET(req: NextRequest) {
  const auth = isAuthorizedCron(req);
  if (!auth.ok) {
    return NextResponse.json(
      { error: "unauthorized", hasProvided: auth.hasProvided, hasExpected: auth.hasExpected },
      { status: 401 },
    );
  }

  try {
    const result = await purgeExpiredTombstones();
    // `remaining` is in the report on purpose: a purge that silently cannot
    // keep up with its backlog looks identical to one with nothing to do.
    logger.info("cron.retention", { purged: result.purged, remaining: result.remaining });
    return NextResponse.json({
      ok: true,
      purged: result.purged,
      remaining: result.remaining,
      retentionDays: Math.round(RETENTION_MS / 86_400_000),
    });
  } catch (e) {
    logger.error("cron.retention.failed", { error: String(e) });
    return NextResponse.json({ error: "retention failed" }, { status: 500 });
  }
}
