import "server-only";
import {
  autoCloseOn,
  everyoneSubmitted,
  planAutoCloseTimer,
  planAutoJob,
  type AutoJobAction,
} from "@/lib/auto-send";
import { compileGroupMonth, findMonthEdition, listGroupMonthRows } from "@/lib/compile";
import { opsFailureCode } from "@/lib/compile-policy";
import { resolveSubmitWindow } from "@/lib/cycle-store";
import { sendGroupMonthEmail } from "@/lib/email";
import { reportOpsAlert } from "@/lib/ops-alert-mail";
import { slackHistoryYearMonth } from "@/lib/slack-awards";
import { generateSlackAwardsForGroup } from "@/lib/slack-awards-job";
import { readSlackAwardsRow } from "@/lib/slack-awards-store";
import { createAdminClient } from "@/lib/supabase";
import type { Group, Month } from "@/lib/types";

/** A failed compile or send waits this long before the poller tries again. */
export const AUTO_SEND_RETRY_MS = 60 * 60 * 1000;
/** Stop starting new work after this much of the 60s function budget. */
const RUN_BUDGET_MS = 30_000;

async function currentMemberIds(groupId: string): Promise<string[]> {
  const admin = createAdminClient();
  const { data, error } = await admin.from("members").select("id").eq("group_id", groupId).is("removed_at", null);
  if (error) throw new Error("Could not load members");
  return (data ?? []).map((row) => row.id as string);
}

export async function allCurrentMembersSubmitted(groupId: string, monthId: string): Promise<boolean> {
  const admin = createAdminClient();
  const [ids, { data: submissions, error }] = await Promise.all([
    currentMemberIds(groupId),
    admin.from("submissions").select("member_id, status").eq("month_id", monthId),
  ]);
  if (error) throw new Error("Could not load submissions");
  return everyoneSubmitted(
    ids,
    ((submissions ?? []) as Array<{ member_id: string; status: string }>).map((row) => ({
      member_id: row.member_id,
      status: row.status,
    })),
  );
}

async function loadGroup(groupId: string): Promise<Group | null> {
  const admin = createAdminClient();
  const { data, error } = await admin.from("groups").select("*").eq("id", groupId).maybeSingle();
  if (error) throw new Error("Could not load group");
  return (data as Group | null) ?? null;
}

/**
 * Option B timer. Call after a final submit, a join, a removal, or a settings
 * change. Starts the 30-minute grace when every current member has submitted,
 * and cancels a pending close when that no longer holds. Never throws: a
 * failure here must not fail the submit, join, or removal that called it.
 */
export async function refreshAutoClose(groupId: string, now: Date = new Date()): Promise<void> {
  try {
    const group = await loadGroup(groupId);
    if (!group) return;
    const window = await resolveSubmitWindow(group, now);
    if (!window.open || !window.yearMonth || window.version == null) return;
    const month = await findMonthEdition(groupId, window.yearMonth, window.version);
    if (!month || month.status !== "open") return;
    const pending = month.auto_close_at ?? null;
    const enabled = autoCloseOn(group);
    if (!enabled && !pending) return;
    const change = planAutoCloseTimer({
      enabled,
      allSubmitted: enabled ? await allCurrentMembersSubmitted(groupId, month.id) : false,
      pendingAutoCloseAt: pending,
      now,
    });
    if (!change) return;
    const admin = createAdminClient();
    if ("set" in change) {
      await admin
        .from("months")
        .update({ auto_close_at: change.set.toISOString() })
        .eq("id", month.id)
        .eq("status", "open")
        .is("auto_close_at", null);
    } else {
      await admin.from("months").update({ auto_close_at: null }).eq("id", month.id);
    }
  } catch (error) {
    console.error("auto-close refresh failed", { groupId, error: opsFailureCode(error) });
  }
}

export type AutoJobResult = {
  groupId: string;
  yearMonth: string;
  version: number;
  action: AutoJobAction["kind"];
  outcome: string;
};

async function pullAwardsIfMissing(group: Group, yearMonth: string): Promise<void> {
  if (group.slack_awards_enabled !== true) return;
  const awardsMonth = slackHistoryYearMonth(yearMonth);
  const existing = await readSlackAwardsRow(group.id, awardsMonth);
  if (existing) return;
  // force=false: owner-edited and hidden rows are never replaced. A Slack
  // failure returns "failed" (and alerts); it never blocks compile or email.
  await generateSlackAwardsForGroup({ groupId: group.id, yearMonth: awardsMonth, force: false });
}

async function deferSend(monthId: string, now: Date): Promise<void> {
  const admin = createAdminClient();
  await admin
    .from("months")
    .update({ send_at: new Date(now.getTime() + AUTO_SEND_RETRY_MS).toISOString() })
    .eq("id", monthId);
}

/**
 * The due-jobs poller. Only groups with an option on are read. Each edition is
 * planned by planAutoJob, then applied: cancel a pending auto-close, close a
 * window (auto-close or the scheduled close), or compile and send. One group's
 * failure does not stop the next. At most one compile runs per call, so the
 * PDF fits the function budget; the next poll picks up the rest.
 */
export async function runDueAutoJobs(
  now: Date = new Date(),
  opts: { dryRun?: boolean } = {},
): Promise<AutoJobResult[]> {
  const started = Date.now();
  const admin = createAdminClient();
  const { data: groups, error } = await admin
    .from("groups")
    .select("*")
    .or("auto_send_after_close.eq.true,auto_close_after_last_submit.eq.true");
  if (error) throw new Error("Could not list groups");

  const results: AutoJobResult[] = [];
  let compileSlots = 1;

  for (const group of (groups ?? []) as Group[]) {
    let months: Month[] = [];
    try {
      months = (await listGroupMonthRows(group.id)).filter(
        (month) => month.status !== "compiled" || month.send_at != null,
      );
    } catch (caught) {
      console.error("auto-send load failed", { groupId: group.id, error: opsFailureCode(caught) });
      continue;
    }

    for (const month of months) {
      const base = { groupId: group.id, yearMonth: month.year_month, version: month.version };
      try {
        const { data: capsule } = await admin
          .from("capsules")
          .select("email_sent_at, email_held")
          .eq("month_id", month.id)
          .maybeSingle();
        const needsSubmitCheck = month.status === "open" && (month.auto_close_at != null || autoCloseOn(group));
        const action = planAutoJob({
          flags: group,
          forceOpenYearMonth: group.force_open_year_month,
          submitEndDay: group.submit_end_day,
          month: {
            yearMonth: month.year_month,
            version: month.version,
            status: month.status,
            autoCloseAt: month.auto_close_at ?? null,
            closedAt: month.closed_at ?? null,
            sendAt: month.send_at ?? null,
          },
          capsule: capsule
            ? {
                emailSentAt: (capsule.email_sent_at as string | null) ?? null,
                emailHeld: Boolean(capsule.email_held),
              }
            : null,
          allSubmitted: needsSubmitCheck ? await allCurrentMembersSubmitted(group.id, month.id) : false,
          now,
        });

        if (action.kind === "none") {
          if (action.reason !== "off" && action.reason !== "no-send-at" && action.reason !== "window-open") {
            results.push({ ...base, action: action.kind, outcome: action.reason });
          }
          continue;
        }
        if (opts.dryRun) {
          results.push({ ...base, action: action.kind, outcome: "dry-run" });
          continue;
        }

        if (action.kind === "cancel-auto-close") {
          await admin.from("months").update({ auto_close_at: null }).eq("id", month.id);
          results.push({ ...base, action: action.kind, outcome: "cancelled" });
          continue;
        }

        if (action.kind === "start-auto-close") {
          await admin
            .from("months")
            .update({ auto_close_at: action.autoCloseAt.toISOString() })
            .eq("id", month.id)
            .eq("status", "open")
            .is("auto_close_at", null);
          results.push({ ...base, action: action.kind, outcome: "started" });
          continue;
        }

        if (action.kind === "close") {
          const { data: closed, error: closeError } = await admin
            .from("months")
            .update({
              status: "closed",
              closed_at: action.closedAt.toISOString(),
              send_at: action.sendAt.toISOString(),
              auto_close_at: null,
            })
            .eq("id", month.id)
            .eq("status", "open")
            .select("id")
            .maybeSingle();
          if (closeError) throw closeError;
          if (closed && group.force_open_year_month === month.year_month) {
            // Force-open would otherwise keep the window open past this close.
            await admin
              .from("groups")
              .update({ force_open_year_month: null })
              .eq("id", group.id)
              .eq("force_open_year_month", month.year_month);
          }
          results.push({ ...base, action: action.kind, outcome: closed ? action.reason : "already-closed" });
          continue;
        }

        // send
        if (Date.now() - started > RUN_BUDGET_MS) {
          results.push({ ...base, action: action.kind, outcome: "next-poll" });
          continue;
        }
        if (month.status !== "compiled") {
          if (compileSlots <= 0) {
            results.push({ ...base, action: action.kind, outcome: "next-poll" });
            continue;
          }
          compileSlots -= 1;
          await pullAwardsIfMissing(group, month.year_month);
          await compileGroupMonth(group, month.year_month, month.version);
        }
        // cron: true respects email_held (Not now) and email_sent_at (never double-send).
        const sent = await sendGroupMonthEmail(group, month.year_month, { cron: true, version: month.version });
        if (sent.reason === "resend-error" || (sent.error && !sent.markedSent)) {
          await deferSend(month.id, now);
          await reportOpsAlert({ route: "autoSend", code: "auto_send_failed", groupId: group.id, memberId: null });
        }
        results.push({ ...base, action: action.kind, outcome: sent.reason });
      } catch (caught) {
        const code = opsFailureCode(caught);
        console.error("auto-send failed", { ...base, error: code });
        if (!opts.dryRun && month.status !== "open") await deferSend(month.id, now).catch(() => undefined);
        await reportOpsAlert({ route: "autoSend", code, groupId: group.id, memberId: null });
        results.push({ ...base, action: "send", outcome: code });
      }
    }
  }
  return results;
}
