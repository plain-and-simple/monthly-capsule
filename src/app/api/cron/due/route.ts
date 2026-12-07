import { NextResponse } from "next/server";
import { runDueAutoJobs } from "@/lib/auto-send-store";
import { authorizeCron } from "@/lib/cron-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Auto-send / auto-close poller. Called every 5 minutes by Supabase pg_cron
 * (pg_net), not by a Vercel cron. Same CRON_SECRET bearer as the other crons.
 * `dry=1` plans without writing, compiling, or sending.
 */
export async function GET(request: Request) {
  if (!authorizeCron(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const dryRun = new URL(request.url).searchParams.get("dry") === "1";
  const results = await runDueAutoJobs(new Date(), { dryRun });
  return NextResponse.json({ ok: true, dryRun, results });
}
