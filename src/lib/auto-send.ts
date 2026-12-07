import { CHICAGO_TZ } from "@/lib/constants";
import { forceOpenStillActive } from "@/lib/cycle";
import { AUTO_CLOSE_PENDING, AUTO_SEND_PENDING } from "@/lib/copy";
import { cycleCloseChicagoDate, lastDayOfMonth, parseYearMonth } from "@/lib/schedule";

/**
 * Optional auto-send (option A) and auto-close (option B). Both are off by
 * default; a group with both off stays on the calendar path (close on
 * submit_end_day, compile after that day, email on email_day).
 *
 * Sequence with both on: last submit → 30 min grace → close → 30 min → send,
 * unless the scheduled close comes first. A Supabase pg_cron job calls the
 * due-jobs route every 5 minutes; these timestamps drive it.
 */
export const AUTO_CLOSE_GRACE_MS = 30 * 60 * 1000;
export const AUTO_SEND_DELAY_MS = 30 * 60 * 1000;
/**
 * A scheduled close older than this is left to the calendar path, so turning
 * an option on never sends an old, forgotten edition.
 */
export const SCHEDULED_CLOSE_LOOKBACK_MS = 3 * 24 * 60 * 60 * 1000;

export type AutoSendFlags = {
  auto_send_after_close?: boolean | null;
  auto_close_after_last_submit?: boolean | null;
};

export function autoSendOn(group: AutoSendFlags): boolean {
  return group.auto_send_after_close === true;
}

export function autoCloseOn(group: AutoSendFlags): boolean {
  return group.auto_close_after_last_submit === true;
}

/** Either option sends about 30 minutes after a close. */
export function autoAnyOn(group: AutoSendFlags): boolean {
  return autoSendOn(group) || autoCloseOn(group);
}

/** UTC offset (ms) of America/Chicago at `utcMs`: wall clock minus UTC. */
function chicagoOffsetMs(utcMs: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: CHICAGO_TZ,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(utcMs));
  const get = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  const wall = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return wall - utcMs;
}

/** The instant that is midnight starting this America/Chicago calendar day. */
export function chicagoMidnightUtc(year: number, month: number, day: number): Date {
  const wall = Date.UTC(year, month - 1, day);
  let utc = wall - chicagoOffsetMs(wall);
  utc = wall - chicagoOffsetMs(utc);
  return new Date(utc);
}

/** End of a Chicago calendar day = midnight starting the next day (handles month and year roll). */
export function chicagoEndOfDayUtc(year: number, month: number, day: number): Date {
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  return chicagoMidnightUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate());
}

/**
 * When an edition's window closes on the calendar. Edition 1 closes at the end
 * of submit_end_day in the cycle month. A force-opened month, or a reopened
 * edition (v2+), stays open through the last day of that cycle month.
 */
export function scheduledCloseAt(input: {
  yearMonth: string;
  version: number;
  submitEndDay: number;
  forceOpenYearMonth: string | null;
}): Date | null {
  const parsed = parseYearMonth(input.yearMonth);
  if (!parsed) return null;
  if (input.version > 1 || input.forceOpenYearMonth === input.yearMonth) {
    return chicagoEndOfDayUtc(parsed.year, parsed.month, lastDayOfMonth(parsed.year, parsed.month));
  }
  const close = cycleCloseChicagoDate(input.yearMonth, input.submitEndDay);
  return chicagoEndOfDayUtc(close.year, close.month, close.day);
}

/**
 * "Everyone has submitted": every current member (not removed) has a final
 * submit for this edition. Drafts do not count. Removed members are not counted.
 */
export function everyoneSubmitted(
  currentMemberIds: readonly string[],
  submissions: readonly { member_id: string; status: string }[],
): boolean {
  if (currentMemberIds.length === 0) return false;
  const submitted = new Set(submissions.filter((row) => row.status === "submitted").map((row) => row.member_id));
  return currentMemberIds.every((id) => submitted.has(id));
}

export type AutoCloseChange = { set: Date } | { clear: true } | null;

/**
 * Option B timer after a submit, a join, a removal, or a setting change.
 * Starts the 30-minute grace when everyone has submitted and none is pending.
 * Cancels a pending close when that no longer holds. Otherwise no change.
 */
export function planAutoCloseTimer(input: {
  enabled: boolean;
  allSubmitted: boolean;
  pendingAutoCloseAt: string | null;
  now: Date;
}): AutoCloseChange {
  const pending = input.pendingAutoCloseAt != null;
  if (!input.enabled) return pending ? { clear: true } : null;
  if (input.allSubmitted && !pending) return { set: new Date(input.now.getTime() + AUTO_CLOSE_GRACE_MS) };
  if (!input.allSubmitted && pending) return { clear: true };
  return null;
}

export type AutoJobMonth = {
  yearMonth: string;
  version: number;
  status: "open" | "closed" | "compiled";
  autoCloseAt: string | null;
  closedAt: string | null;
  sendAt: string | null;
};

export type AutoJobCapsule = { emailSentAt: string | null; emailHeld: boolean } | null;

export type AutoJobAction =
  | { kind: "none"; reason: string }
  | { kind: "cancel-auto-close" }
  | { kind: "start-auto-close"; autoCloseAt: Date }
  | { kind: "close"; closedAt: Date; sendAt: Date; reason: "auto-close" | "scheduled-close" }
  | { kind: "send" };

/**
 * What the poller should do for one edition right now. Pure: the caller loads
 * the rows and applies the action. Flags are read at fire time, so turning an
 * option off stops any pending close or send.
 */
export function planAutoJob(input: {
  flags: AutoSendFlags;
  forceOpenYearMonth: string | null;
  submitEndDay: number;
  month: AutoJobMonth;
  capsule: AutoJobCapsule;
  allSubmitted: boolean;
  now: Date;
}): AutoJobAction {
  const { month, now } = input;
  if (!autoAnyOn(input.flags)) return { kind: "none", reason: "off" };

  if (month.status === "open") {
    if (month.autoCloseAt) {
      if (!autoCloseOn(input.flags) || !input.allSubmitted) return { kind: "cancel-auto-close" };
      if (now.getTime() >= Date.parse(month.autoCloseAt)) {
        return {
          kind: "close",
          closedAt: now,
          sendAt: new Date(now.getTime() + AUTO_SEND_DELAY_MS),
          reason: "auto-close",
        };
      }
    }
    const scheduled = scheduledCloseAt({
      yearMonth: month.yearMonth,
      version: month.version,
      submitEndDay: input.submitEndDay,
      forceOpenYearMonth: input.forceOpenYearMonth,
    });
    const forceActive =
      input.forceOpenYearMonth === month.yearMonth && forceOpenStillActive(input.forceOpenYearMonth, undefined, now);
    if (scheduled && !forceActive && now.getTime() >= scheduled.getTime()) {
      if (now.getTime() - scheduled.getTime() > SCHEDULED_CLOSE_LOOKBACK_MS) {
        return { kind: "none", reason: "stale" };
      }
      return {
        kind: "close",
        closedAt: scheduled,
        sendAt: new Date(Math.max(scheduled.getTime() + AUTO_SEND_DELAY_MS, now.getTime())),
        reason: "scheduled-close",
      };
    }
    // Fallback for option B: the submit, join, and removal hooks never fail the
    // request, so a missed hook is caught here on the next poll.
    if (!month.autoCloseAt && autoCloseOn(input.flags) && input.allSubmitted) {
      return { kind: "start-auto-close", autoCloseAt: new Date(now.getTime() + AUTO_CLOSE_GRACE_MS) };
    }
    return { kind: "none", reason: month.autoCloseAt ? "grace" : "window-open" };
  }

  if (!month.sendAt) return { kind: "none", reason: "no-send-at" };
  if (now.getTime() < Date.parse(month.sendAt)) return { kind: "none", reason: "waiting" };
  if (input.capsule?.emailSentAt) return { kind: "none", reason: "already-sent" };
  if (input.capsule?.emailHeld) return { kind: "none", reason: "held" };
  return { kind: "send" };
}

/** "Tue, Dec 8, 3:42 PM CT" in America/Chicago. */
export function formatChicagoWhen(at: Date): string {
  const text = new Intl.DateTimeFormat("en-US", {
    timeZone: CHICAGO_TZ,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(at);
  return `${text} CT`;
}

/**
 * Owner settings line for a pending auto-close or auto-send, or null. Only
 * future times are shown; an already-sent or held capsule shows nothing.
 */
export function autoSendStatusLine(
  months: readonly {
    status: string;
    auto_close_at?: string | null;
    send_at?: string | null;
    /** The capsule was already emailed, or the owner chose Not now. */
    sentOrHeld?: boolean;
  }[],
  now: Date,
): string | null {
  for (const month of months) {
    if (month.status === "open" && month.auto_close_at && Date.parse(month.auto_close_at) > now.getTime()) {
      return AUTO_CLOSE_PENDING(formatChicagoWhen(new Date(month.auto_close_at)));
    }
  }
  for (const month of months) {
    if (month.status !== "open" && month.send_at && Date.parse(month.send_at) > now.getTime() && !month.sentOrHeld) {
      return AUTO_SEND_PENDING(formatChicagoWhen(new Date(month.send_at)));
    }
  }
  return null;
}
