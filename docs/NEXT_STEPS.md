# Next steps

Parked work for Monthly Capsule. Do not start an item until Chandler says go.

**Status at a glance (2026-12-07):**
- Auto-send and auto-close: done. Live since 2026-12-07 (PR #86); per-group owner checkboxes, off by default.
- Letter text flow around a lead photo: done. Merged in PR #85 (2741ef9) after Chandler approved a private real-capsule render.
- PDF download file name: done. Same PR.
- Follow-up idea (parked): widen the narrow left column when the lead photo is landscape and sits top right.

---

## Auto-send after close, and auto-close after the last submit

**Status:** Live on Production since 2026-12-07. PR #86 merged (17443a3), both migrations applied, the pg_cron poller `capsule-auto-send` runs every 5 minutes, and the hand run on the regression test group passed. Owners turn it on per group with two Settings checkboxes, off by default; every group is off until Chandler turns one on. Details in `docs/CAPSULE_BOT.md`.

### What the PR does

- Two owner settings under "Send on its own", both off by default: `groups.auto_send_after_close` (A) and `groups.auto_close_after_last_submit` (B).
- `months.auto_close_at`, `months.closed_at`, `months.send_at` drive a poller at `/api/cron/due` (CRON_SECRET). Supabase `pg_cron` + `pg_net` call it every 5 minutes; the secret comes from Supabase Vault (`capsule_cron_secret`), never the repo. No new Vercel cron.
- B: a final submit, a join, a removal, or a settings save rechecks "everyone has submitted" (current members only; drafts do not count). It starts `auto_close_at` = now + 30 min, or clears it. The poller rechecks again at fire time.
- Close (auto-close, or the scheduled close when A or B is on): month status `closed`, `send_at` = close + 30 min, and a matching force-open is cleared so late submits are rejected.
- Send: pull a Slack draft first when awards are on and no row exists (`force: false`, so owner-edited and hidden rows are left alone; a Slack failure never blocks), compile if needed, then send through the cron path (`email_held` and `email_sent_at` win). At most one compile per poll. A failure retries an hour later and sends one ops alert.
- A scheduled close more than 3 days old is left to the calendar path, so turning an option on never sends an old edition.
- If a submit, join, or removal hook misses the option B timer, the poller starts it on its next run when everyone has submitted.
- The daily crons are unchanged. Compile runs at send time, so the owner can't press Not now before an auto-send. Turning the option off during the 30 minutes stops the send.

### Answers (Chandler, 2026-12-06)

1. Both on: last submit → 30 min grace → close → 30 min → send (about 60 minutes), unless the scheduled close comes first.
2. A pending auto-close is cancelled when a current member joins, or when someone still has not submitted.
3. Awards on and no draft yet at an early close: pull from Slack first, leave owner-edited or hidden rows alone, and a Slack failure never blocks compile or email.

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

### Open questions (answered 2026-12-06, see above)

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

---

## Letter text flow around a lead photo

**Status:** Done. Merged in PR #85 as 2741ef9 on 2026-12-07 (prod `dpl_HWhNjwR7nGayQWPmAFTEDYfRS82J`). A real capsule was rendered privately and Chandler approved it. Reading order: left column top to bottom, then the right column; the photo goes full width above both columns when it fits, otherwise top right with the right column continuing under it.

**Follow-up idea (parked):** with a landscape lead photo top right, the left column can get narrow (about 185pt). Widen it, or prefer full width for landscape photos. Needs Chandler's go and a private render.

### What shipped in the PR

- The L-wrap is gone: `fitBesidePage`, `finishBeside`, and `sharedParagraphGap` were removed from `src/lib/capsule-b2.ts`.
- Text always starts top left. Two shapes remain:
  1. **Full width above both columns** (`fitPhotosThenText` / `tryRowLeaf`), as chosen. Preferred whenever it fits.
  2. **Photo at the top of the right column** (`fitTextLeftPage`): the letter runs down the left column, then continues in the right column under the photo. Used when a portrait cannot sit full width (a 3:4 phone photo full width is taller than the page body), so the page stays full instead of spilling to an extra page.
- The short portrait page (`buildPortraitBeside`) is mirrored: text on the left, photo on the right.
- Spread pages use the same two shapes; text that still does not fit paginates at body size.
- A new sweep test checks reading order for 1–3 photos, six aspects, and 60–700 words: the first line is top left, and columns never go back to the left.
- The side-column fit wraps once per width instead of a binary search, so long-letter layout is about 2× faster than before.

**Needs Chandler's eye:** shape 2 (photo top right, text continues under it) is the one place this differs from "photo full width above both columns". Full width alone would push most single-portrait letters of 90+ words onto two pages. If he wants strict full width anyway, it is a one-line change in `buildPortraitFeature` and `trySpreadLeaf`.

**Problem:** On a letter page with a lead photo in the upper left, the letter text starts in the upper-right column beside the photo. Once the text reaches the bottom of the photo, it continues in the left column below the photo, then jumps back to the right column. Readers find that right → left → right order confusing.

**Root cause:** This is not a CSS-column or Chromium wrap bug. The B2 planner in `src/lib/capsule-b2.ts` pre-positions every line; `renderCapsuleHtml` in `src/lib/capsule-b2-html.ts` and the Chromium print step only paint that plan.

`fitBesidePage` (same planner file) places one or more photos in a left column at their real aspect, flows the first part of the letter in a single column to the right of that stack (`besideBox`, `columns: 1`), then flows the remainder underneath across the full page width (`belowBox`). When more than 36 tokens remain, `belowColumns` is set to 2, so the below block itself is left-then-right. Combined reading order is right (beside) → left (below) → right (below).

Callers of that wrap:

- `finishBeside`, used by `buildPortraitFeature` (`portrait-feature`) and as a fallback for `landscape-hero`
- `trySpreadLeaf`, when a full-width photo row is rejected for leaving too much empty space, or when the beside layout wins the fill/area comparison (spread path, single photo only)

`flowText` already fills two columns left-to-right within a single region. `fitPhotosThenText` and `tryRowLeaf` already implement newspaper flow: photos in a full-width row on top, then text in one or two columns below. `buildPortraitBeside` only fills the right column beside the photo and does not wrap underneath.

### Chosen fix (Chandler)

Text must start in the **left column**, run all the way down that column, then jump to the **top of the right column**. That is standard newspaper column flow. Do not start beside a left photo on the right, and do not wrap under the photo into the left column after already using the right.

**Photo placement:** put the lead photo (or photo row) **full width above both columns**. Both columns then start at the same height under the photo, so the first text is in the upper left, the left column runs to the bottom, and the jump lands at the top of the right column. This already exists as `fitPhotosThenText` / `tryRowLeaf`. Prefer that path, and paginate at body size when a full-width photo plus two-column text does not fit on one page.

A photo at the top of the left column, with text continuing under it and the right column starting at the top beside the photo, also follows left-then-right in principle. It is a worse fit: text would still appear in the upper right next to the photo, which is what made the current page look like it started on the right. Use full-width above both columns, not a left-column cut-in.

Rejected: keeping the current L-wrap (right beside the photo, then left under it, then right again), or filling only the right column beside a left photo.

### Notes

- Must not change or drop any letter text. A plan that would drop a word or a photo must still fail the PDF step.
- This is a PDF layout change: render a real capsule privately and show it to Chandler in chat before merge. No real letters, photos, member names, emails, group names, or screenshots in the PR, commits, issues, or artifacts.
- Check multi-photo letters (side stacks and full-width rows), no-photo letters (`text-only`, should stay as they are), and page breaks / continuation pages (a continuation page has no lead).
- Unit tests around `fitBesidePage`, `portrait-feature`, and spread leaves will need updating if that path is removed or constrained.

### Acceptance / smoke checklist

Do not run this against production. Use a local or preview group, or a private real-capsule render shared only in chat. Never put real letters, photos, member names, emails, or group names in the PR or artifacts.

- [ ] A letter with a lead photo and enough text for two columns reads in one clear order: photo full width at the top, then the left column all the way down, then the top of the right column. No text starts in the upper right. No right → left → right jump.
- [ ] No letter text is dropped, rewritten, or reordered except for the intended layout flow. No photo is dropped.
- [ ] No-photo letters still paginate as they do today.
- [ ] Multi-photo letters still place every photo. The lead still prefers people over objects. Trim limits are unchanged.
- [ ] Continuation and overflow pages still keep every remaining word. A continuation page does not invent a new confusing wrap.
- [ ] A private real-capsule render was shown to Chandler before merge.
- [ ] No real letters, photos, names, emails, or group names in the PR or artifacts.

---

## PDF download file name uses the compile month

**Status:** Done. Merged in PR #85 as 2741ef9 on 2026-12-07. `capsulePdfFilename` now uses `writingYearMonth`; storage paths and hrefs are unchanged; tests updated as listed below. Email attachments use the same helper.

**Problem:** The site labels a capsule with the writing month (the cycle key minus one). A capsule compiled in early December is labeled "November 2026" on the site, the PDF cover, and the email body. The download file name still uses the stored cycle key, so that capsule saves as `<slug>-2026-12.pdf`.

**Root cause:** PR #72 switched visible names to `writingYearMonth` / `capsuleMonthLabel` in `src/lib/schedule.ts`, and left download file names on the stored cycle key.

`capsulePdfFilename` in `src/lib/capsule-pdf.ts` builds `<slug>-<yearMonth>.pdf` (plus `-vN` after v1) from that cycle key. `loadStoredCapsulePdf` and `generateAndStoreCapsulePdf` in `src/lib/capsule-pdf-store.ts` pass it through as `filename`. Download routes call `capsulePdfResponse` in `src/lib/capsule-pdf-response.ts`, which sets `Content-Disposition` with `pdfContentDisposition`. Compiled email attachments in `src/lib/email.ts` use the same `pdf.filename`.

### Chosen fix

Reuse `writingYearMonth` inside `capsulePdfFilename` for the date part, so cycle key `2026-12` downloads as `<slug>-2026-11.pdf`. Do not invent a second month-shift helper.

**Change only the download name** (and the email attachment, which uses the same helper). Leave `capsulePdfStoragePath` as `${groupId}/pdfs/${yearMonth}/v${edition}.pdf` on the cycle key. Do not move, rename, or rewrite stored PDFs, archives, or letters. No migration.

**Versions:** keep the current suffix. v1 has no suffix; a reopened month is `<slug>-2026-11-v2.pdf`, then `-v3`, and so on. Reopening still creates a new edition; it does not replace the prior stored object or its path.

### Notes

- Update `src/lib/capsule-pdf.test.ts`: `capsulePdfFilename("Cedar Street", "2026-12", 1)` should be `cedar-street-2026-11.pdf`, and version 2 should be `cedar-street-2026-11-v2.pdf`. Storage path and href tests stay on the cycle key. January must roll to the previous December (`2026-01` → `...-2025-12.pdf`).
- Confirm the email attachment name follows the same helper.
- This is a file-name change, not a PDF layout change, so a private real-capsule render is not required before merge. Still smoke a download so a November capsule saves as `...-2026-11.pdf`.
- No real group names, member names, emails, or letters in the PR or artifacts.
