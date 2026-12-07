import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AUTO_CLOSE_GRACE_MS,
  AUTO_SEND_DELAY_MS,
  autoSendStatusLine,
  chicagoEndOfDayUtc,
  chicagoMidnightUtc,
  everyoneSubmitted,
  planAutoCloseTimer,
  planAutoJob,
  scheduledCloseAt,
  type AutoJobMonth,
  type AutoSendFlags,
} from "./auto-send";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

const OFF: AutoSendFlags = { auto_send_after_close: false, auto_close_after_last_submit: false };
const A: AutoSendFlags = { auto_send_after_close: true, auto_close_after_last_submit: false };
const B: AutoSendFlags = { auto_send_after_close: false, auto_close_after_last_submit: true };
const BOTH: AutoSendFlags = { auto_send_after_close: true, auto_close_after_last_submit: true };

// Cycle 2026-12 closes at the end of Dec 8 (Chicago) = 2026-12-09T06:00Z.
const CLOSE = new Date("2026-12-09T06:00:00Z");
const minutes = (n: number) => n * 60 * 1000;

function month(partial: Partial<AutoJobMonth> = {}): AutoJobMonth {
  return {
    yearMonth: "2026-12",
    version: 1,
    status: "open",
    autoCloseAt: null,
    closedAt: null,
    sendAt: null,
    ...partial,
  };
}

function plan(input: {
  flags: AutoSendFlags;
  now: Date;
  month?: Partial<AutoJobMonth>;
  capsule?: { emailSentAt: string | null; emailHeld: boolean } | null;
  allSubmitted?: boolean;
  forceOpenYearMonth?: string | null;
}) {
  return planAutoJob({
    flags: input.flags,
    forceOpenYearMonth: input.forceOpenYearMonth ?? null,
    submitEndDay: 8,
    month: month(input.month),
    capsule: input.capsule ?? null,
    allSubmitted: input.allSubmitted ?? false,
    now: input.now,
  });
}

describe("auto-send times (America/Chicago)", () => {
  it("finds Chicago midnight across both DST changes", () => {
    expect(chicagoMidnightUtc(2026, 12, 9).toISOString()).toBe("2026-12-09T06:00:00.000Z");
    expect(chicagoMidnightUtc(2026, 7, 9).toISOString()).toBe("2026-07-09T05:00:00.000Z");
    expect(chicagoMidnightUtc(2026, 3, 8).toISOString()).toBe("2026-03-08T06:00:00.000Z");
    expect(chicagoMidnightUtc(2026, 3, 9).toISOString()).toBe("2026-03-09T05:00:00.000Z");
    expect(chicagoMidnightUtc(2026, 11, 1).toISOString()).toBe("2026-11-01T05:00:00.000Z");
    expect(chicagoMidnightUtc(2026, 11, 2).toISOString()).toBe("2026-11-02T06:00:00.000Z");
  });

  it("ends a day at the next midnight, rolling month and year", () => {
    expect(chicagoEndOfDayUtc(2026, 12, 31).toISOString()).toBe("2027-01-01T06:00:00.000Z");
    expect(chicagoEndOfDayUtc(2026, 2, 28).toISOString()).toBe("2026-03-01T06:00:00.000Z");
  });

  it("closes edition 1 at the end of submit_end_day, and v2 or a force-open at month end", () => {
    expect(scheduledCloseAt({ yearMonth: "2026-12", version: 1, submitEndDay: 8, forceOpenYearMonth: null })).toEqual(
      CLOSE,
    );
    const monthEnd = new Date("2027-01-01T06:00:00Z");
    expect(scheduledCloseAt({ yearMonth: "2026-12", version: 2, submitEndDay: 8, forceOpenYearMonth: null })).toEqual(
      monthEnd,
    );
    expect(
      scheduledCloseAt({ yearMonth: "2026-12", version: 1, submitEndDay: 8, forceOpenYearMonth: "2026-12" }),
    ).toEqual(monthEnd);
    expect(scheduledCloseAt({ yearMonth: "bad", version: 1, submitEndDay: 8, forceOpenYearMonth: null })).toBeNull();
  });
});

describe("everyone has submitted (option B)", () => {
  it("counts only final submits from current members; drafts do not count", () => {
    expect(everyoneSubmitted(["a", "b"], [{ member_id: "a", status: "submitted" }, { member_id: "b", status: "draft" }])).toBe(
      false,
    );
    expect(
      everyoneSubmitted(["a", "b"], [
        { member_id: "a", status: "submitted" },
        { member_id: "b", status: "submitted" },
      ]),
    ).toBe(true);
  });

  it("does not count a removed member (the caller passes current members only)", () => {
    expect(
      everyoneSubmitted(["a"], [
        { member_id: "a", status: "submitted" },
        { member_id: "gone", status: "draft" },
      ]),
    ).toBe(true);
    expect(everyoneSubmitted([], [])).toBe(false);
  });
});

describe("option B timer", () => {
  const now = new Date("2026-12-05T18:00:00Z");

  it("starts a 30-minute grace on the last submit, once", () => {
    expect(planAutoCloseTimer({ enabled: true, allSubmitted: true, pendingAutoCloseAt: null, now })).toEqual({
      set: new Date(now.getTime() + AUTO_CLOSE_GRACE_MS),
    });
    expect(
      planAutoCloseTimer({ enabled: true, allSubmitted: true, pendingAutoCloseAt: now.toISOString(), now }),
    ).toBeNull();
  });

  it("cancels a pending close when a member joins and has not submitted", () => {
    expect(
      planAutoCloseTimer({ enabled: true, allSubmitted: false, pendingAutoCloseAt: now.toISOString(), now }),
    ).toEqual({ clear: true });
  });

  it("cancels a pending close when the option is turned off, and does nothing while off", () => {
    expect(
      planAutoCloseTimer({ enabled: false, allSubmitted: true, pendingAutoCloseAt: now.toISOString(), now }),
    ).toEqual({ clear: true });
    expect(planAutoCloseTimer({ enabled: false, allSubmitted: true, pendingAutoCloseAt: null, now })).toBeNull();
  });
});

describe("auto-send poller plan", () => {
  it("does nothing with both options off, even after the close (calendar path)", () => {
    expect(plan({ flags: OFF, now: new Date(CLOSE.getTime() + minutes(45)) })).toEqual({ kind: "none", reason: "off" });
    expect(
      plan({
        flags: OFF,
        now: new Date(CLOSE.getTime() + minutes(45)),
        month: { status: "closed", sendAt: CLOSE.toISOString() },
      }),
    ).toEqual({ kind: "none", reason: "off" });
  });

  it("option A: closes at the scheduled close and sends 30 minutes later", () => {
    expect(plan({ flags: A, now: new Date(CLOSE.getTime() - minutes(1)) }).kind).toBe("none");
    expect(plan({ flags: A, now: new Date(CLOSE.getTime() + minutes(3)) })).toEqual({
      kind: "close",
      closedAt: CLOSE,
      sendAt: new Date(CLOSE.getTime() + AUTO_SEND_DELAY_MS),
      reason: "scheduled-close",
    });
    const closed = { status: "closed" as const, closedAt: CLOSE.toISOString(), sendAt: new Date(CLOSE.getTime() + AUTO_SEND_DELAY_MS).toISOString() };
    expect(plan({ flags: A, now: new Date(CLOSE.getTime() + minutes(20)), month: closed })).toEqual({
      kind: "none",
      reason: "waiting",
    });
    expect(plan({ flags: A, now: new Date(CLOSE.getTime() + minutes(31)), month: closed })).toEqual({ kind: "send" });
  });

  it("a late poll never sets send_at in the past beyond now", () => {
    const now = new Date(CLOSE.getTime() + minutes(90));
    const action = plan({ flags: A, now });
    expect(action).toMatchObject({ kind: "close", closedAt: CLOSE, sendAt: now });
  });

  it("does not close or send an edition whose scheduled close is days old", () => {
    expect(plan({ flags: A, now: new Date(CLOSE.getTime() + 4 * 24 * 60 * minutes(1)) })).toEqual({
      kind: "none",
      reason: "stale",
    });
  });

  it("does not close while a force-open keeps the month open", () => {
    const now = new Date("2026-12-20T12:00:00Z");
    expect(plan({ flags: A, now, forceOpenYearMonth: "2026-12" })).toEqual({ kind: "none", reason: "window-open" });
  });

  it("option B: waits out the grace, then closes now and sends 30 minutes later", () => {
    const last = new Date("2026-12-05T18:00:00Z");
    const autoCloseAt = new Date(last.getTime() + AUTO_CLOSE_GRACE_MS).toISOString();
    expect(
      plan({ flags: B, now: new Date(last.getTime() + minutes(10)), month: { autoCloseAt }, allSubmitted: true }),
    ).toEqual({ kind: "none", reason: "grace" });
    const fire = new Date(last.getTime() + minutes(32));
    expect(plan({ flags: B, now: fire, month: { autoCloseAt }, allSubmitted: true })).toEqual({
      kind: "close",
      closedAt: fire,
      sendAt: new Date(fire.getTime() + AUTO_SEND_DELAY_MS),
      reason: "auto-close",
    });
  });

  it("both on: last submit → 30 min grace → close → 30 min → send (about 60 minutes)", () => {
    const last = new Date("2026-12-05T18:00:00Z");
    const autoCloseAt = new Date(last.getTime() + AUTO_CLOSE_GRACE_MS);
    const close = plan({ flags: BOTH, now: autoCloseAt, month: { autoCloseAt: autoCloseAt.toISOString() }, allSubmitted: true });
    expect(close.kind).toBe("close");
    if (close.kind !== "close") return;
    expect(close.sendAt.getTime() - last.getTime()).toBe(minutes(60));
    expect(
      plan({
        flags: BOTH,
        now: close.sendAt,
        month: { status: "closed", closedAt: close.closedAt.toISOString(), sendAt: close.sendAt.toISOString() },
      }),
    ).toEqual({ kind: "send" });
  });

  it("option B: the poller starts a missed grace timer, but only when everyone has submitted", () => {
    const now = new Date("2026-12-05T18:00:00Z");
    expect(plan({ flags: B, now, allSubmitted: true })).toEqual({
      kind: "start-auto-close",
      autoCloseAt: new Date(now.getTime() + AUTO_CLOSE_GRACE_MS),
    });
    expect(plan({ flags: B, now, allSubmitted: false })).toEqual({ kind: "none", reason: "window-open" });
    expect(plan({ flags: A, now, allSubmitted: true })).toEqual({ kind: "none", reason: "window-open" });
    // The scheduled close wins over starting a new grace.
    expect(plan({ flags: B, now: new Date(CLOSE.getTime() + minutes(1)), allSubmitted: true })).toMatchObject({
      kind: "close",
      reason: "scheduled-close",
    });
  });

  it("option B: the scheduled close still applies when it comes first, and still sends", () => {
    expect(plan({ flags: B, now: new Date(CLOSE.getTime() + minutes(2)) })).toMatchObject({
      kind: "close",
      closedAt: CLOSE,
      reason: "scheduled-close",
    });
  });

  it("option B: a join (not everyone submitted) or turning B off cancels a pending close at fire time", () => {
    const autoCloseAt = "2026-12-05T18:30:00.000Z";
    const now = new Date("2026-12-05T18:31:00Z");
    expect(plan({ flags: B, now, month: { autoCloseAt }, allSubmitted: false })).toEqual({ kind: "cancel-auto-close" });
    expect(plan({ flags: A, now, month: { autoCloseAt }, allSubmitted: true })).toEqual({ kind: "cancel-auto-close" });
  });

  it("Not now (email_held) blocks auto-send, and a sent capsule is never sent again", () => {
    const due = { status: "compiled" as const, sendAt: "2026-12-09T06:30:00.000Z" };
    const now = new Date("2026-12-09T07:00:00Z");
    expect(plan({ flags: A, now, month: due, capsule: { emailSentAt: null, emailHeld: true } })).toEqual({
      kind: "none",
      reason: "held",
    });
    expect(
      plan({ flags: A, now, month: due, capsule: { emailSentAt: "2026-12-09T06:31:00Z", emailHeld: false } }),
    ).toEqual({ kind: "none", reason: "already-sent" });
    expect(plan({ flags: A, now, month: due, capsule: { emailSentAt: null, emailHeld: false } })).toEqual({ kind: "send" });
  });

  it("a closed or compiled edition with no send_at is left to the calendar path", () => {
    const now = new Date("2026-12-10T12:00:00Z");
    expect(plan({ flags: A, now, month: { status: "compiled" } })).toEqual({ kind: "none", reason: "no-send-at" });
    expect(plan({ flags: A, now, month: { status: "closed" } })).toEqual({ kind: "none", reason: "no-send-at" });
  });
});

describe("auto-send settings line", () => {
  const now = new Date("2026-12-05T18:00:00Z");

  it("shows a pending auto-close, then a pending send, in Central time", () => {
    expect(
      autoSendStatusLine([{ status: "open", auto_close_at: "2026-12-05T18:30:00Z" }], now),
    ).toBe("Everyone has submitted. Submit closes Sat, Dec 5, 12:30 PM CT.");
    expect(autoSendStatusLine([{ status: "closed", send_at: "2026-12-05T19:00:00Z" }], now)).toBe(
      "The capsule sends Sat, Dec 5, 1:00 PM CT.",
    );
  });

  it("shows nothing for a past time, or a sent or held capsule", () => {
    expect(autoSendStatusLine([{ status: "closed", send_at: "2026-12-05T17:00:00Z" }], now)).toBeNull();
    expect(autoSendStatusLine([{ status: "closed", send_at: "2026-12-05T19:00:00Z", sentOrHeld: true }], now)).toBeNull();
  });
});

describe("auto-send wiring locks", () => {
  it("adds columns that default off, and keeps the secret out of the repo", () => {
    const schema = read("supabase/migrations/20261206120000_auto_send_close.sql");
    expect(schema).toContain("auto_send_after_close boolean not null default false");
    expect(schema).toContain("auto_close_after_last_submit boolean not null default false");
    expect(schema).not.toMatch(/\b(drop|delete|truncate)\b/i);
    expect(schema).not.toMatch(/update\s+public\.(submissions|capsules|photos)/i);
    const poller = read("supabase/migrations/20261206120100_auto_send_poller.sql");
    expect(poller).toContain("vault.decrypted_secrets");
    expect(poller).toContain("/api/cron/due");
    expect(poller).not.toMatch(/Bearer [A-Za-z0-9]{16,}/);
  });

  it("protects the due-jobs route with CRON_SECRET and adds no Vercel cron", () => {
    const route = read("src/app/api/cron/due/route.ts");
    expect(route.indexOf("authorizeCron(request)")).toBeLessThan(route.indexOf("runDueAutoJobs("));
    const vercel = JSON.parse(read("vercel.json")) as { crons: Array<{ path: string }> };
    expect(vercel.crons.map((cron) => cron.path)).toEqual(["/api/cron/compile", "/api/cron/email", "/api/cron/slack-awards"]);
  });

  it("starts the option B timer only after a final submit, and rechecks on join and removal", () => {
    const submit = read("src/actions/submit.ts");
    expect(submit).toMatch(/if \(result\.status === "submitted"\) \{\s*\/\/[^\n]*\n\s*await refreshAutoClose\(groupId\);/);
    expect(read("src/actions/kick-member.ts")).toContain("await refreshAutoClose(groupId);");
    expect(read("src/lib/memberships.ts")).toContain("await refreshAutoClose(input.groupId);");
  });

  it("sends through the cron path (held and sent capsules are skipped) and pulls awards without force", () => {
    const store = read("src/lib/auto-send-store.ts");
    expect(store).toContain("sendGroupMonthEmail(group, month.year_month, { cron: true, version: month.version })");
    expect(store).toContain("force: false");
    expect(store.indexOf("pullAwardsIfMissing(group")).toBeLessThan(store.indexOf("compileGroupMonth(group"));
    expect(store).not.toContain("forceResend");
  });
});
