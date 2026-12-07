-- Optional auto-send and auto-close. Additive only; both options default off.
-- Does not change letters, submissions, capsules, or any existing column.

alter table public.groups
  add column auto_send_after_close boolean not null default false,
  add column auto_close_after_last_submit boolean not null default false;

comment on column public.groups.auto_send_after_close is
  'Option A. When true, compile and email the capsule about 30 minutes after the submit window closes, instead of waiting for email_day.';

comment on column public.groups.auto_close_after_last_submit is
  'Option B. When true, close the window 30 minutes after every current member has a final submit (drafts do not count), then send about 30 minutes later.';

alter table public.months
  add column auto_close_at timestamptz,
  add column closed_at timestamptz,
  add column send_at timestamptz;

comment on column public.months.auto_close_at is
  'Option B: when the window auto-closes. Set when the last current member submits; cleared when that no longer holds (a member joins).';

comment on column public.months.closed_at is
  'When the auto-send poller closed this edition (auto-close or the scheduled close). Null on the calendar-only path.';

comment on column public.months.send_at is
  'When the auto-send poller compiles (if needed) and emails this edition. email_held and email_sent_at still win.';

-- The poller scans only editions with pending work.
create index months_auto_close_pending_idx on public.months (auto_close_at) where auto_close_at is not null;
create index months_send_pending_idx on public.months (send_at) where send_at is not null;
