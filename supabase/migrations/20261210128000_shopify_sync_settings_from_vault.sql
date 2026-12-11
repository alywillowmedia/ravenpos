-- Shopify sync settings from Supabase Vault.
-- The sync needs two values in the database: the project URL and the shared secret that the
-- scheduled jobs and the worker kick send to the edge functions. On the hosted project the
-- database role cannot run ALTER DATABASE ... SET, so those values are kept in Supabase Vault
-- instead (Vault secrets named shopify_sync_supabase_url and shopify_sync_cron_secret). The older
-- app.settings.supabase_url / app.settings.shopify_sync_cron_secret settings still work as a fallback.
-- Idempotent: safe to re-apply. After storing the Vault secrets, run
--   SELECT public.shopify_sync_schedule_jobs();
-- again (no migration needed).

-- ---------------------------------------------------------------------------
-- public.shopify_sync_setting(name): the one place that finds those two values.
-- Vault first (only where it exists), then the database setting. Empty or whitespace-only
-- counts as not set. Any other name returns NULL. Returns a secret, so the database owner only.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.shopify_sync_setting(p_name text)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_vault_name text;
  v_value text;
BEGIN
  v_vault_name := CASE p_name
    WHEN 'supabase_url' THEN 'shopify_sync_supabase_url'
    WHEN 'shopify_sync_cron_secret' THEN 'shopify_sync_cron_secret'
    ELSE NULL
  END;
  IF v_vault_name IS NULL THEN
    RETURN NULL;
  END IF;

  IF to_regclass('vault.decrypted_secrets') IS NOT NULL THEN
    BEGIN
      EXECUTE 'SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = $1 ORDER BY created_at DESC LIMIT 1'
        INTO v_value
        USING v_vault_name;
    EXCEPTION WHEN OTHERS THEN
      v_value := NULL;
    END;
    v_value := NULLIF(btrim(v_value), '');
    IF v_value IS NOT NULL THEN
      RETURN v_value;
    END IF;
  END IF;

  RETURN NULLIF(btrim(pg_catalog.current_setting('app.settings.' || p_name, true)), '');
END;
$$;

-- Database owner only: no role may call it, including service_role.
REVOKE ALL ON FUNCTION public.shopify_sync_setting(text) FROM PUBLIC, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Scheduler: same as 20261210125000 except that both values come from the helper, in the
-- presence check and in the job commands (which read them each time they RUN, so the secret
-- is never copied into cron.job and changing it needs no rescheduling).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.shopify_sync_schedule_jobs()
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_url text := public.shopify_sync_setting('supabase_url');
  v_secret text := public.shopify_sync_setting('shopify_sync_cron_secret');
  v_job record;
  v_why text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    v_why := 'pg_cron extension not installed';
  ELSIF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_net') THEN
    v_why := 'pg_net extension not installed';
  ELSIF v_url IS NULL OR v_secret IS NULL THEN
    v_why := 'missing the project URL or the cron secret (store Vault secrets shopify_sync_supabase_url and shopify_sync_cron_secret, or set app.settings.supabase_url and app.settings.shopify_sync_cron_secret)';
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
          url := rtrim(public.shopify_sync_setting('supabase_url'), '/') || %L,
          headers := jsonb_build_object(
            'Content-Type', 'application/json',
            'Authorization', 'Bearer ' || public.shopify_sync_setting('shopify_sync_cron_secret')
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

REVOKE ALL ON FUNCTION public.shopify_sync_schedule_jobs() FROM PUBLIC, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Worker kick: same as 20261210121000 except that both values come from the helper.
-- Best effort: never raises, silent when pg_net or the values are missing.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.kick_shopify_sync_worker()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_url text;
  v_secret text;
BEGIN
  BEGIN
    v_url := public.shopify_sync_setting('supabase_url');
    v_secret := public.shopify_sync_setting('shopify_sync_cron_secret');
    IF v_url IS NULL OR v_secret IS NULL THEN
      RETURN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_net') THEN
      RETURN;
    END IF;
    PERFORM net.http_post(
      url := v_url || '/functions/v1/shopify-sync-worker',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || v_secret
      ),
      body := '{}'::jsonb
    );
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;
END;
$$;

REVOKE ALL ON FUNCTION public.kick_shopify_sync_worker() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.kick_shopify_sync_worker() TO service_role;

-- Schedule now if the values are already stored (a no-op, answering 'skipped: ...', otherwise).
SELECT public.shopify_sync_schedule_jobs();
