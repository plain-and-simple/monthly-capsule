# Monthly Capsule: features and architecture

How the whole app works, checked against the code on `main` as of 2026-12-20. Product rules are locked in `README.md`; how to work on the code is in `AGENTS.md`. How the Capsule bot manages this repo is in `docs/CAPSULE_BOT.md`.

This repo is PUBLIC. Keep real letters, photos, member names, emails, group names, Slack names and secrets out of docs, commits and PRs.

## Contents
1. Stack and hosting
2. Data model and storage
3. Accounts, groups and the member experience
4. Writing windows, editions and reopening
5. Submitting a letter
6. Cross-group submission reuse
7. Compile, PDF layout and Slack awards
8. Email
9. Auto-close and auto-send
10. Jobs and crons
11. Testing and CI
12. Known open items

## 1. Stack and hosting
- **App:** Next.js 15 App Router + React 19 + TypeScript, on Vercel (team plain-and-simple1, project monthly-capsule, Hobby plan). Live at https://capsule.plainandsimple.app. It is a separate Vercel project from the marketing site, with no `basePath`.
- **Database, auth, storage:** Supabase Postgres + Storage (project `uqqxauszzorzhmngcnvf`). Supabase Auth is not used: the app has its own accounts, bcrypt password hashes and signed httpOnly JWT cookies (`capsule_account`, `capsule_session`).
- **Server access:** all data I/O uses the Supabase service role on the server. RLS is on and `anon`/`authenticated` have no table grants.
- **Scheduling:** Vercel Cron for the daily jobs; Supabase `pg_cron` + `pg_net` for the 5-minute auto-send poller.
- **Email:** Resend (From display name **Capsule**).
- **PDF:** HTML/CSS printed by headless Chromium (`puppeteer-core` + `@sparticuz/chromium-min`), with `sharp` for photo work and `pdf-lib`.
- **Optional Slack awards:** Slack Web API with `SLACK_BOT_TOKEN` (see `docs/slack-awards.md`).
- **Env vars:** listed in `README.md` → Env and `.env.example`.

## 2. Data model and storage
Tables (all in `supabase/migrations/`, applied in file-name order):

| Table | Purpose |
| --- | --- |
| `accounts` | One login per person: `preferred_name`, unique email, `password_hash`, `banned_at`, `session_version`. |
| `members` | A seat linking an account to a group (`account_id`, `preferred_name`, `role`, `removed_at`). One seat per account per group. |
| `groups` | Name, bcrypt PIN hash, schedule days, `force_open_year_month`, `capsule_theme`, `slack_awards_enabled`, `auto_send_after_close`, `auto_close_after_last_submit`. |
| `months` | One row per edition: `year_month` (cycle key), `version`, status. Unique `group_id + year_month + version`; at most one open row per group. Auto fields: `auto_close_at`, `closed_at`, `send_at`. |
| `submissions` | One per member per edition (`month_id + member_id`). `status` is `draft` or `submitted`; `body` is the letter; `submitted_at`. |
| `photos` | Photo rows per submission: `storage_path`, size, `sort_order`, `faces` (browser face boxes). |
| `capsules` | One compiled capsule per edition (`month_id` unique): `archive` snapshot, `pdf_storage_path`, `email_sent_at`, `email_held`. |
| `cycle_email_sends` | Send-once stamps for open and reminder emails, per member per group-month. |
| `capsule_email_deliveries` | Per-recipient delivery claims for capsule email. |
| `group_slack_awards` | Stored Slack awards per group and month, with `owner_edited` and `hidden`. |
| `pin_attempts`, `login_attempts`, `password_reset_attempts`, `studio_attempts` | Rate limits (5 / 15 minutes per key). |
| `password_reset_tokens` | SHA-256 of the emailed reset secret, expiry, `used_at`. |

**Storage:** private bucket `capsule-photos`.
- Photos: `{groupId}/{monthId}/{submissionId}/{nonce}-{sortOrder}.{ext}` (`photoStoragePath` in `src/lib/submit.ts`). Every submission owns its own files; no storage path is shared between submissions. Files are served with signed URLs that last 1 hour.
- PDFs: `{groupId}/pdfs/{yearMonth}/v{edition}.pdf` (stored cycle key, not the writing month).

## 3. Accounts, groups and the member experience
- **Landing `/`:** Sign in and Create an account. Create a group appears only when signed in.
- **Accounts:** `preferred_name`, email, password (min 8). No phone or SMS. Password reset: `/forgot` emails a one-hour single-use link; `/reset/[token]` sets the new password.
- **Your groups `/manage`:** after login, always the list of the account's groups (owner/member and an action tag), plus Join existing Capsule and create.
- **Create `/create`:** needs the studio code (`CREATE_GROUP_CODE`), then account details and a required group name (max 40 characters). The group UUID and PIN are shown once; the PIN is stored only as a bcrypt hash.
- **Join `/join` and invite `/join/[uuid]`:** signed-in users enter group ID (or the invite's group) + PIN + preferred name. Signed-out users create an account or sign in and return to the same invite (`next=/join/{uuid}`). A leftover seat with no `account_id` must finish the account before drafting or submitting.
- **Group home `/g/[uuid]`:** open/closed state, Write your letter, Read the capsule, the People roster (names only; Submitted vs Not yet while open), Invite, and owner controls: Open submit early, Reopen for a new version, Close & make capsule, Settings.
- **Settings `/g/[uuid]/settings` (owner only):** Capsule theme (Classic / Warm / Minimal / Heritage), schedule days, group name, Slack awards, auto-send / auto-close checkboxes, Regenerate PIN.
- Sessions are host-only cookies on `capsule.plainandsimple.app`. Capsules need a session; there are no public capsule pages. Timezone is America/Chicago for every group.

## 4. Writing windows, editions and reopening
- Schedule: `submit_start_day` (default 1; 20–31 means the previous month), `submit_end_day` (default 8), `email_day` (default 9). Rule: open 1–31; `1 ≤ close < email_day ≤ 28`; open datetime must be before close.
- **Cycle key vs writing month:** a month row's `year_month` is the cycle key (the month when the window closes). Visible labels and PDF file names use the **writing month** = cycle key minus one (`writingYearMonth`), so cycle `2026-12` shows as November 2026.
- **Open early:** the owner opens the next cycle early.
- **Reopen:** after a capsule is compiled, the owner can reopen that writing month for a new version. This creates a new `months` row (v2, then v3, …) with an empty submission set. Earlier editions, their letters and their PDFs are never replaced or deleted.
- URLs: `/g/[uuid]/capsule/[YYYY-MM]` is v1; later editions are `/g/[uuid]/capsule/[YYYY-MM]/v2` etc. PDF download is the same path + `/pdf`.

## 5. Submitting a letter (`/g/[uuid]/submit`)
- Letter up to **20,000 characters** (`maxLength` in the form; the server rejects longer). Up to **6 photos** (`MAX_PHOTOS`). Submit needs a letter or at least one photo; a draft may be empty.
- **Drafts:** while the window is open, letter text autosaves as a draft (first save about 1 s after typing, then about 2 s debounce and on blur). A copy also lives in browser `localStorage` (per group + month + member) so a reload restores unsaved text. A transient failure keeps the text, shows "Couldn't save, retrying…", and retries. Photos never autosave.
- **Save as draft** stays hidden from the capsule. **Save and submit** is the final action; after submit the letter stays editable until the window closes. The server rejects writes when the window is closed or the seat has no account.
- **Photos:** the browser compresses (1600 px long edge, WebP or JPEG, ~0.8, 1 MB cap) and detects faces (`FaceDetector`, stored in `photos.faces`). The server re-encodes with `sharp` and strips EXIF.
- **Safe commit order** (`runSubmitPhotoCommit` in `src/lib/submit.ts`): save a draft row if needed → compress → upload new photos → insert new photo rows → write the submission → only then delete dropped photos. If an upload or insert fails, only the new uploads are removed. If the final write fails, the new photos are rolled back. Existing photos are never deleted before the new state is saved.
- A final submit calls `refreshAutoClose` so auto-close can start its grace timer.

## 6. Cross-group submission reuse (PR #90, live 2026-12-19)
For members whose account is in more than one group. Code: `src/lib/recent-submissions.ts`, `src/lib/recent-submissions-store.ts`, `reuseSubmission` in `src/actions/submit.ts`, UI in `src/components/submit-form.tsx`. No migration.

- **Where it shows:** a "Use a letter from another group" panel on the submit page, only while the window is open and at least one source qualifies. If there is more than one source, a picker lists them (newest first).
- **Eligible sources:** the same account's `submitted` letters in other groups where the membership is not removed, with the same writing month as the target, submitted within the last **14 days**, and with content. Only the newest letter per source group is offered.
- **"Copy from another submission":** copies text and photos into the target as a **draft**. The browser `localStorage` draft for the target is cleared so old local text cannot overwrite the copy.
- **"Submit the exact same":** copies and marks the target `submitted` through the same write rules as a normal submit, then calls `refreshAutoClose`.
- **Photos:** each source photo is duplicated with Supabase Storage `copy` into the target submission's own path, with new photo rows that keep order, size and face boxes. Source photos are never changed or deleted, and paths are never shared.
- **Overwrite:** if the target already has a submitted letter, or a draft with text or photos, either action asks for confirmation ("Confirm before replacing your current letter."). Replaced target photos are deleted only after the new commit succeeds.
- **Partial failure:** only newly copied files, new photo rows and a newly created target row are cleaned up; an existing target submission and its photos stay intact.
- The server actions re-check account ownership, the open window and source eligibility; they do not trust the client.

## 7. Compile, PDF layout and Slack awards
- **Compile** (`compileGroupMonth` in `src/lib/compile.ts`) runs after the close day ends (daily cron), on owner "Close & make capsule", or at auto-send time. It is idempotent per `month_id` and writes a durable `archive` snapshot (letters, names, photo paths, HTML, theme, edition) so later edits or theme changes never rewrite history.
- A month is marked compiled only after the archive is stored and `pdf_storage_path` is set. A plan that would drop a word or photo fails the PDF step; a valid archive is never rewritten.
- **On-screen capsule:** newspaper weave (photos beside paragraphs), in `src/lib/capsule-theme.ts` and `src/components/capsule-document.tsx`.
- **PDF keepsake (B2 magazine layout):** `src/lib/capsule-b2.ts` picks one of 14 templates per person from text length and photo shapes; headless Chromium prints it.
  - Photos keep their shape, trim at most ~10% per side, and never cut stored faces. Every photo is placed; the lead photo prefers people.
  - **Reading order (PR #85):** text starts top left, runs down the left column, then continues in the right column. The lead photo goes full width above both columns when that fits; otherwise it sits top right and the right column continues under it.
  - Long letters paginate onto more spread pages.
- **PDF file name (PR #85):** download and email attachment names are `<group-slug>-YYYY-MM.pdf` using the writing month, plus `-v2`, `-v3` for later editions (`capsulePdfFilename` in `src/lib/capsule-pdf.ts`). Storage paths keep the cycle key.
- Missing PDFs are generated on first download. Email never generates a PDF during send. Compile and PDF routes get 2048 MB and 60 s (`vercel.json`).
- **Slack awards (optional, off by default):** a monthly job stores the previous Chicago calendar month's counts; the awards page follows the letters. Owners can edit, hide or refresh it. A Slack failure never blocks compile or email.

## 8. Email
All through `/api/cron/email` (daily) and owner actions, via Resend. Subject of the capsule email: **Your monthly capsule is ready**.
- **Capsule email** on `email_day`: every compiled, unsent edition that is not held. Recipients are deduped; `email_sent_at` is set only after every deliverable recipient is accepted. The stored PDF is attached when it exists.
- **Open email** on the Chicago day the window opens; **reminder** two Chicago days before close, only to members without a final submit. Each is sent at most once per member per group-month.
- Owner Send / Send again / Not now (`email_held`). Owner email actions have a timeout so they never hang on "Sending…".
- Failures of saves and submits send an ops alert to `ALERT_EMAIL` (route, code, ids; never letter text), throttled.

## 9. Auto-close and auto-send (PR #86, live 2026-12-07)
- **Per group, off by default.** Owner checkboxes in Settings: `groups.auto_send_after_close` (A) and `groups.auto_close_after_last_submit` (B). The calendar path stays the default for groups with both off.
- **B:** when every current member has a final submit (drafts don't count), `months.auto_close_at` = now + 30 min. When it fires, the poller rechecks, closes the edition and sets `send_at` = close + 30 min.
- **A:** after a close (scheduled or auto), `send_at` = close + 30 min when A or B is on.
- Both on: last submit → 30 min grace → close → 30 min → send.
- **Membership changes** (join, removal, settings save) and submits call `refreshAutoClose`, which starts or cancels a pending auto-close.
- **Send:** pull a Slack awards draft first when awards are on and none exists (owner-edited or hidden rows are left alone; a Slack failure never blocks), compile if needed, then send. `email_held` and `email_sent_at` win. A failed send retries 1 hour later and sends one ops alert. A scheduled close more than 3 days old is left to the calendar path.
- **Poller:** Supabase `pg_cron` job `capsule-auto-send`, every 5 minutes (`*/5 * * * *`), calls `GET /api/cron/due` with `Authorization: Bearer` from Supabase Vault. `?dry=1` plans without writing, compiling or sending. Migration: `supabase/migrations/20261206120100_auto_send_poller.sql`.
- **Off switch:** `select cron.unschedule('capsule-auto-send');` (re-enable by re-running the poller migration). Turning a group's two flags off also stops its pending close or send.
- If `CRON_SECRET` is rotated, the Vault copy must be updated to the same value or the poller gets 401s.

## 10. Jobs and crons
All cron routes require `Authorization: Bearer $CRON_SECRET`.

| Route | Scheduler | Schedule (UTC) | Central time |
| --- | --- | --- | --- |
| `/api/cron/compile` | Vercel | `10 6 * * *` | 12:10 AM CST / 1:10 AM CDT |
| `/api/cron/email` | Vercel | `0 15 * * *` | 9:00 AM CST / 10:00 AM CDT |
| `/api/cron/slack-awards` | Vercel | `15 6 1 * *` | 12:15 AM CST / 1:15 AM CDT on the 1st |
| `/api/cron/due` | Supabase pg_cron | `*/5 * * * *` | every 5 minutes |

## 11. Testing and CI
- **Unit:** Vitest (`npm test`) and `npm run typecheck`.
- **E2E:** Playwright in `e2e/`. Safe by default: it runs a local server unless `E2E_BASE_URL` is set, and refuses production unless `E2E_ALLOW_PRODUCTION=1`.
- **`CI` workflow** (PRs and pushes to `main`): Unit (vitest + typecheck), and E2E smoke on a local `next start`. It gets no production secrets.
- **`E2E production` workflow:** runs on GitHub `deployment_status` when Vercel marks a **Production** deployment successful, so every merge to `main` (including docs) triggers it against the live site. Chandler's standing rule is not to run E2E against production; switching this workflow to manual-only is waiting on his decision.
- **Known flakes:** vitest can fail with `Timeout calling onTaskUpdate` when `src/lib/capsule-b2.test.ts` runs 44–57 s on a slow CI runner; rerun once. `next/font` download failures at build time are also transient; rerun once.
- **Vercel previews** are behind Vercel Authentication (SSO), so signed-in browser checks on a preview need a logged-in browser session. Preview deployments use the production database, so a submit on a preview is a real submit.

## 12. Known open items (not started unless Chandler says go)
1. Owner **"Close & make capsule"** can hang on "Working…": the server action compiles the PDF inline with no timeout. Diagnosed, not built.
2. **Landscape lead photo:** when it sits top right, the left text column is narrow. Widen it or prefer full width. Parked; needs a private render.
3. **`E2E production` manual-only:** waiting on Chandler.
4. **QA group test addresses:** `example.com` addresses are rejected by Resend; changing them to a test inbox is waiting on Chandler.
5. **Stale open PRs** from Sep–Oct 2026 (#17, #18, #28, #57, #58, #61). Their previews count toward Vercel Hobby deployment storage.
6. **Auto-send Settings checkboxes** were still unverified on prod because they are hidden while the window is closed.
7. Backlog: new theme on the B2 layout, server-side face detection, renderer cold start.
