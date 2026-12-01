-- ClickCode monitor: run the "monitor" Edge Function every 5 minutes.
-- No new tables. Run in the Supabase SQL Editor, one step at a time.
-- This file is public: never write a real secret or project address into it.

-- Step 1: extensions
create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Step 2: in the SQL Editor ONLY, replace the two placeholders, run once, then clear the editor.
--   <PROJECT_URL>     looks like https://abcdefgh.supabase.co
--   <MONITOR_SECRET>  exactly the value saved in Edge Functions -> Secrets
select vault.create_secret('<PROJECT_URL>', 'monitor_project_url');
select vault.create_secret('<MONITOR_SECRET>', 'monitor_secret');

-- Step 3: connect the Telegram buttons to the function (run once, after the function is deployed)
select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'monitor_project_url') || '/functions/v1/monitor?action=setup',
    headers := jsonb_build_object('Content-Type', 'application/json',
        'x-monitor-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'monitor_secret')),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
);

-- Step 4: the schedule
select cron.schedule(
    'clickcode-monitor',
    '*/5 * * * *',
    $$
    select net.http_post(
        url := (select decrypted_secret from vault.decrypted_secrets where name = 'monitor_project_url') || '/functions/v1/monitor',
        headers := jsonb_build_object('Content-Type', 'application/json',
            'x-monitor-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'monitor_secret')),
        body := '{}'::jsonb,
        timeout_milliseconds := 150000
    );
    $$
);

-- Check what happened (status 200 = good)
-- select status_code, content, error_msg, created from net._http_response order by created desc limit 5;

-- To stop the monitor:
-- select cron.unschedule('clickcode-monitor');
