# Next steps

Parked work for Monthly Capsule. Do not start an item until Chandler says go.

---

## Auto-send after close, and auto-close after the last submit

**Status:** Parked until Chandler says go (after 2026-12-08)

**Goal:** Give each group two optional settings so a capsule can go out without waiting for a separate Email capsule day, and so the submit window can close once every current member has submitted, with a short grace period to edit.

### Options (per group, both off by default)

**A. Send 30 minutes after close.** When the scheduled submit window ends, compile and email the capsule about 30 minutes later, instead of waiting for `email_day`.

**B. Auto-close after the last submit, then send.** When every current member has a final submit (a draft does not count), wait 30 minutes so people can still edit, then close the window. Send about 30 minutes after that close. Removed or departed members are not counted toward "last person."

The existing calendar path stays the default: close on `submit_end_day`, compile after that day ends, email on `email_day`. Owners can still Send now, or choose Not now (`email_held`), which must still block auto-send.

If both options are on, the intended sequence is: last submit → 30-minute grace → close → 30 minutes → send (about 60 minutes after the last submit), unless the scheduled close comes first.

### Why close and send are separate dates today

This was a product choice from v1, not an accident, and not because of Vercel Hobby cron limits.

- Settings have always had three day fields. Defaults are close on day 8 and email on day 9. The schema and `validateSchedule` require `submit_end_day < email_day` (both 1–28 of the cycle month), so email cannot share the close calendar day. See `README.md` (product locks / schedule), `src/lib/schedule.ts`, and `supabase/migrations/20260909120000_init.sql`.
- Close is the end of `submit_end_day` in America/Chicago, then compile. Email is a later, optional step on `email_day`. After compile, the owner can Send or Not now (`email_held` holds the cron). See `README.md` and PR #8.
- Compile and email are separate jobs on purpose: the PDF must already be stored before Resend runs, because generating a PDF during send can blow the function timeout. See `AGENTS.md`.

The daily Vercel crons (`compile` at `10 6 * * *` UTC, after midnight Chicago once the close day has ended; `email` at `0 15 * * *` UTC, 9 AM CT) are how that day-level design runs. They are not the reason the dates were split.

### Constraints

- **Vercel Hobby crons run at most once a day** (invoked sometime in the scheduled hour). A 30-minute close or send cannot come from `vercel.json` cron alone.
- Compile still has to finish and store the archive plus PDF before email. A valid archive is never rewritten. Submitted letters are never lost or rewritten. Reopening a compiled month creates v2 / v3; it does not replace the prior version or resend it.
- Late submits after close stay rejected. During the 30-minute grace in option B, the window is still open, so edits are allowed.
- If a new current member is added, or a counted member is removed, "everyone has submitted" must be rechecked and a pending auto-close cancelled when it no longer holds.
- Idempotent send: stamp `email_sent_at` only after every deliverable recipient is accepted; never double-send. `email_held` skips auto-send.
- Owner edits or a hidden awards section must be able to land before compile. Prefer compiling as the first step of the send job so the 30 minutes after close can also be a short review window.
- Slack awards: the monthly job runs at `15 6 1 * *` UTC (just after midnight CT on the 1st) and stores the previous Chicago calendar month, which is the writing month for that cycle. If a group auto-closes and compiles before that pull, the awards page can be missing. Compile should pull a draft first when awards are on and no row exists yet, and must leave owner-edited or hidden rows alone. A Slack failure still must not block compile or email.
- Keep the daily Vercel crons for the default date-based path (compile, open/reminder/capsule email, and the 1st-of-month awards pull).

### Recommended approach

Use **Supabase `pg_cron` + `pg_net`** to call a `CRON_SECRET`-protected due-jobs route every 5–15 minutes. Drive that route with timestamps (`auto_close_at` / `send_at`), not with another Vercel daily cron.

- Option A, or a scheduled close under B: set `send_at` to 30 minutes after close. The poller compiles if needed, then sends when `now >= send_at`, the PDF exists, and the capsule is not held or already sent.
- Option B: when the last current member submits, set `auto_close_at` to now + 30 minutes. The poller closes, then sets `send_at` to 30 minutes after that close.
- Do this only for groups that turned the options on.

**Why this over the other free options:** it stays on the existing free stack, reuses the current compile and email logic, and is accurate enough for a 30-minute target. A `send_at` column plus a frequent poller is straightforward to make idempotent.

**Alternatives considered:**

- **GitHub Actions schedule** every 5–15 minutes: free for this public repo, but cron is often delayed, and it would put the job secret in Actions instead of next to the database.
- **Trigger only on last submit, with no poller:** cannot fire "30 minutes after end of day" for option A, and is weaker if a process dies before the delay runs.

Do not add a fourth Vercel cron to try to get 30-minute timing. Do not upgrade to Vercel Pro just for this.

### Open questions

1. If both options are on, is the sequence 30 minutes of grace, then close, then another 30 minutes before send (about 60 minutes after the last submit)?
2. If someone joins during the grace window, or a member is removed so "everyone has submitted" is no longer true, should the auto-close timer cancel (recommended) or only be rechecked at fire time?
3. If awards are on and the writing-month draft is not in yet when an early close compiles, should that compile pull Slack first (recommended), wait, or send without the page?

### Acceptance / smoke checklist

Do not run this against production. Use a local or preview group only. Never put real letters, photos, member names, emails, or group names in the PR or artifacts.

- [ ] Both options default off. A group with them off still closes on `submit_end_day` and emails on `email_day`.
- [ ] Option A: after the scheduled close, the capsule is compiled and emailed about 30 minutes later, not on `email_day`.
- [ ] Option B: the window stays open until every current member has a final submit, plus 30 minutes; drafts do not count; removed members do not count; late submits after close are rejected.
- [ ] Option B send: email goes out about 30 minutes after that auto-close.
- [ ] A pending auto-close is cancelled if a new current member is added, or if removals mean someone still has not submitted.
- [ ] `email_held` (Not now) blocks auto-send. Owner Send still works. A already-sent capsule is not emailed again.
- [ ] Reopening a compiled month creates a new empty edition (v2+). The prior version, its letters, and its PDF are unchanged and are not resent.
- [ ] Awards: an early close can still include a freshly pulled draft when the setting is on and no row exists; owner-edited and hidden rows are left alone; a Slack failure does not block compile or email.
- [ ] Compile still requires the archive and PDF; a valid archive is not rewritten; submitted letters are not rewritten.
- [ ] Existing daily crons still run for groups on the calendar path (compile, open/reminder/capsule email, awards on the 1st).
