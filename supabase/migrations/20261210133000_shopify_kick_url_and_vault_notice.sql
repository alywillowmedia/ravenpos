-- Worker kick trims a trailing slash off the project URL (as the scheduled jobs already do), and a failed
-- Vault read is reported with a notice (the setting name and error code only, never a value).
-- Both functions are re-created from 20261210128000; the bodies are otherwise verbatim, grants restated.
-- Idempotent: safe to re-apply.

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
      RAISE NOTICE 'Could not read the Shopify sync setting % from Vault (error %); using the database setting instead', p_name, SQLSTATE;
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
      url := rtrim(v_url, '/') || '/functions/v1/shopify-sync-worker',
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
