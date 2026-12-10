-- Schedule the Shopify sync jobs: the outbox worker every minute, the reconcile job every 15 minutes.
-- Idempotent: each job is unscheduled, then scheduled again. Skips with a NOTICE (never errors) when
-- pg_cron / pg_net are missing or the settings are unset, so it is a no-op on the local test database.
--
-- Settings (the same ones kick_shopify_sync_worker() reads, so there is one place to configure):
--   app.settings.supabase_url
--   app.settings.shopify_sync_cron_secret
-- Unlike 056, the job command reads both settings when it RUNS, so the secret is never copied into
-- cron.job; rotating the setting takes effect without re-running this migration.

DO $$
DECLARE
  v_url text := NULLIF(current_setting('app.settings.supabase_url', true), '');
  v_secret text := NULLIF(current_setting('app.settings.shopify_sync_cron_secret', true), '');
  v_job record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    RAISE NOTICE 'pg_cron extension not installed; skipping Shopify sync cron setup.';
    RETURN;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_net') THEN
    RAISE NOTICE 'pg_net extension not installed; skipping Shopify sync cron setup.';
    RETURN;
  END IF;

  IF v_url IS NULL OR v_secret IS NULL THEN
    RAISE NOTICE 'Missing app.settings.supabase_url or app.settings.shopify_sync_cron_secret; skipping Shopify sync cron setup.';
    RETURN;
  END IF;

  FOR v_job IN
    SELECT * FROM (VALUES
      ('shopify-sync-worker', '* * * * *',    '/functions/v1/shopify-sync-worker', '{}'),
      ('shopify-reconcile',   '*/15 * * * *', '/functions/v1/shopify-reconcile',   '{"mode":"scheduled"}')
    ) AS j(name, schedule, path, body)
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
          body := %L::jsonb
        ) AS request_id;
        $sql$,
        v_job.path,
        v_job.body
      )
    );
  END LOOP;
END $$;
