-- Worker kick trims a trailing slash off the project URL, like the scheduled jobs do; a failed Vault read is
-- reported with a notice that holds no secret (migration 20261210133000). Rolled back.

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT * FROM no_plan();

-- Grants are unchanged.
SELECT is(has_function_privilege('anon', 'public.kick_shopify_sync_worker()', 'EXECUTE'), FALSE, 'anon cannot kick');
SELECT is(has_function_privilege('authenticated', 'public.kick_shopify_sync_worker()', 'EXECUTE'), FALSE, 'authenticated cannot kick');
SELECT is(has_function_privilege('service_role', 'public.kick_shopify_sync_worker()', 'EXECUTE'), TRUE, 'service_role can kick');
SELECT is(has_function_privilege('anon', 'public.shopify_sync_setting(text)', 'EXECUTE'), FALSE, 'anon cannot read a setting');
SELECT is(has_function_privilege('authenticated', 'public.shopify_sync_setting(text)', 'EXECUTE'), FALSE, 'authenticated cannot read a setting');
SELECT is(has_function_privilege('service_role', 'public.shopify_sync_setting(text)', 'EXECUTE'), FALSE, 'service_role cannot read a setting');

-- A URL stored with a trailing slash (or several) still makes one clean address.
DELETE FROM vault.secrets WHERE name IN ('shopify_sync_supabase_url', 'shopify_sync_cron_secret');
SELECT vault.create_secret('https://kick.example.test//', 'shopify_sync_supabase_url');
SELECT vault.create_secret('kick-secret', 'shopify_sync_cron_secret');
SELECT lives_ok($$SELECT public.kick_shopify_sync_worker()$$, 'kick does not raise');
SELECT is((SELECT url FROM net.http_request_queue ORDER BY id DESC LIMIT 1),
  'https://kick.example.test/functions/v1/shopify-sync-worker', 'the kick address has no double slash');

-- Without a trailing slash: unchanged.
SELECT vault.update_secret(id, 'https://kick2.example.test') FROM vault.secrets WHERE name = 'shopify_sync_supabase_url';
SELECT public.kick_shopify_sync_worker();
SELECT is((SELECT url FROM net.http_request_queue ORDER BY id DESC LIMIT 1),
  'https://kick2.example.test/functions/v1/shopify-sync-worker', 'a URL without a slash is unchanged');

-- The Vault read failure path: a notice naming the setting and the error code only, never the value or the
-- error text (which could quote a value). The view is owned by supabase_admin, so the failure cannot be forced
-- here; the source is checked instead.
SELECT ok(pg_get_functiondef('public.shopify_sync_setting(text)'::regprocedure)
            ~ 'EXCEPTION WHEN OTHERS THEN\s+RAISE NOTICE ''Could not read the Shopify sync setting % from Vault \(error %\); using the database setting instead'', p_name, SQLSTATE;',
  'a failed Vault read raises a notice with the setting name and error code');
SELECT ok(pg_get_functiondef('public.shopify_sync_setting(text)'::regprocedure) !~ 'RAISE NOTICE[^;]*(v_value|SQLERRM)',
  'the notice never carries the value or the error text');

SELECT * FROM finish();
ROLLBACK;
