-- Schedule the Shopify sync jobs: the outbox worker every minute, the reconcile job every 15 minutes.
-- The work lives in public.shopify_sync_schedule_jobs(), which this migration creates and calls.
-- Where pg_cron / pg_net are missing or the settings are unset it returns 'skipped: <why>' (and
-- raises a NOTICE) instead of erroring, so it is a no-op on the local test database. Once the owner
-- has set the settings, run `SELECT public.shopify_sync_schedule_jobs();` again; no migration needed.
--
-- Settings (the same ones kick_shopify_sync_worker() reads, so there is one place to configure):
--   app.settings.supabase_url
--   app.settings.shopify_sync_cron_secret
-- Unlike 056, the job commands read both settings when they RUN, so the secret is never copied into
-- cron.job; rotating the setting takes effect without rescheduling.
-- Idempotent: each job is unscheduled, then scheduled again.

CREATE OR REPLACE FUNCTION public.shopify_sync_schedule_jobs()
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_url text := NULLIF(current_setting('app.settings.supabase_url', true), '');
  v_secret text := NULLIF(current_setting('app.settings.shopify_sync_cron_secret', true), '');
  v_job record;
  v_why text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    v_why := 'pg_cron extension not installed';
  ELSIF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_net') THEN
    v_why := 'pg_net extension not installed';
  ELSIF v_url IS NULL OR v_secret IS NULL THEN
    v_why := 'missing app.settings.supabase_url or app.settings.shopify_sync_cron_secret';
  END IF;

  IF v_why IS NOT NULL THEN
    RAISE NOTICE 'Skipping Shopify sync cron setup: %', v_why;
    RETURN 'skipped: ' || v_why;
  END IF;

  FOR v_job IN
    SELECT * FROM (VALUES
      ('shopify-sync-worker', '* * * * *',    '/functions/v1/shopify-sync-worker', '{}',                  55000),
      ('shopify-reconcile',   '*/15 * * * *', '/functions/v1/shopify-reconcile',   '{"mode":"scheduled"}', 140000)
    ) AS j(name, schedule, path, body, timeout_ms)
  LOOP
    BEGIN
      PERFORM cron.unschedule(v_job.name);
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;

    PERFORM cron.schedule(
      v_job.name,
      v_job.schedule,
      format(
        $sql$
        SELECT net.http_post(
          url := rtrim(current_setting('app.settings.supabase_url'), '/') || %L,
          headers := jsonb_build_object(
            'Content-Type', 'application/json',
            'Authorization', 'Bearer ' || current_setting('app.settings.shopify_sync_cron_secret')
          ),
          body := %L::jsonb,
          timeout_milliseconds := %s
        ) AS request_id;
        $sql$,
        v_job.path,
        v_job.body,
        v_job.timeout_ms
      )
    );
  END LOOP;

  RETURN 'scheduled';
END;
$$;

-- Database owner only.
REVOKE ALL ON FUNCTION public.shopify_sync_schedule_jobs() FROM PUBLIC, anon, authenticated, service_role;

SELECT public.shopify_sync_schedule_jobs();
