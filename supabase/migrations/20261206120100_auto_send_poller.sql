-- Auto-send poller: every 5 minutes, call the CRON_SECRET-protected due-jobs route.
--
-- Apply only AFTER the auto-send code is deployed to production, and only after
-- the secret exists in Supabase Vault (never put the secret in this public repo):
--
--   select vault.create_secret('<the same value as Vercel CRON_SECRET>', 'capsule_cron_secret');
--
-- The route does nothing for groups that have both options off.
-- To stop the poller: select cron.unschedule('capsule-auto-send');

create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.schedule(
  'capsule-auto-send',
  '*/5 * * * *',
  $job$
  select net.http_get(
    url := 'https://capsule.plainandsimple.app/api/cron/due',
    headers := jsonb_build_object(
      'Authorization',
      'Bearer ' || coalesce(
        (select decrypted_secret from vault.decrypted_secrets where name = 'capsule_cron_secret' limit 1),
        ''
      )
    ),
    timeout_milliseconds := 60000
  );
  $job$
);
