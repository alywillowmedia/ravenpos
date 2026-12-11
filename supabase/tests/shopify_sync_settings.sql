-- Shopify sync settings helper: reads the project URL and the cron secret from Supabase Vault
-- first, then from the older app.settings.* database settings. Everything is rolled back.

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT * FROM no_plan();

-- Shapes and privileges: the helper returns a secret, so it is owner-only.
SELECT has_function('public', 'shopify_sync_setting', ARRAY['text'], 'setting helper exists');
SELECT is(has_function_privilege('anon', 'public.shopify_sync_setting(text)', 'EXECUTE'), FALSE, 'anon cannot read settings');
SELECT is(has_function_privilege('authenticated', 'public.shopify_sync_setting(text)', 'EXECUTE'), FALSE, 'authenticated cannot read settings');
SELECT is(has_function_privilege('service_role', 'public.shopify_sync_setting(text)', 'EXECUTE'), FALSE, 'service_role cannot read settings');
SELECT is(
  (SELECT prosecdef FROM pg_proc WHERE oid = 'public.shopify_sync_setting(text)'::regprocedure),
  TRUE, 'the helper is security definer'
);
SELECT ok(
  EXISTS (SELECT 1 FROM pg_proc, unnest(proconfig) AS c WHERE oid = 'public.shopify_sync_setting(text)'::regprocedure AND c = 'search_path=""'),
  'the helper pins an empty search_path'
);
SELECT is(has_function_privilege('anon', 'public.kick_shopify_sync_worker()', 'EXECUTE'), FALSE, 'anon still cannot kick');
SELECT is(has_function_privilege('authenticated', 'public.kick_shopify_sync_worker()', 'EXECUTE'), FALSE, 'authenticated still cannot kick');
SELECT is(has_function_privilege('service_role', 'public.kick_shopify_sync_worker()', 'EXECUTE'), TRUE, 'service_role can still kick');
SELECT is(has_function_privilege('service_role', 'public.shopify_sync_schedule_jobs()', 'EXECUTE'), FALSE, 'service_role still cannot run the scheduler');

-- Neither source set.
SELECT set_config('app.settings.supabase_url', '', TRUE);
SELECT set_config('app.settings.shopify_sync_cron_secret', '', TRUE);
SELECT is(public.shopify_sync_setting('supabase_url'), NULL, 'neither source: url is NULL');
SELECT is(public.shopify_sync_setting('shopify_sync_cron_secret'), NULL, 'neither source: secret is NULL');

-- Unknown names are never answered, even when a value exists under that name.
SELECT set_config('app.settings.something_else', 'leak', TRUE);
SELECT is(public.shopify_sync_setting('something_else'), NULL, 'unknown name returns NULL');
SELECT is(public.shopify_sync_setting('service_role_key'), NULL, 'unknown name returns NULL (key)');
SELECT is(public.shopify_sync_setting(NULL), NULL, 'NULL name returns NULL');

-- Database setting only.
SELECT set_config('app.settings.supabase_url', 'https://setting.example.test', TRUE);
SELECT set_config('app.settings.shopify_sync_cron_secret', 'setting-secret', TRUE);
SELECT is(public.shopify_sync_setting('supabase_url'), 'https://setting.example.test', 'setting only: url');
SELECT is(public.shopify_sync_setting('shopify_sync_cron_secret'), 'setting-secret', 'setting only: secret');

-- Whitespace-only counts as not set.
SELECT set_config('app.settings.supabase_url', '   ', TRUE);
SELECT is(public.shopify_sync_setting('supabase_url'), NULL, 'whitespace-only setting is NULL');
SELECT set_config('app.settings.supabase_url', 'https://setting.example.test', TRUE);

-- Vault wins over the setting.
SELECT vault.create_secret('https://vault.example.test', 'shopify_sync_supabase_url');
SELECT vault.create_secret('vault-secret', 'shopify_sync_cron_secret');
SELECT is(public.shopify_sync_setting('supabase_url'), 'https://vault.example.test', 'vault wins: url');
SELECT is(public.shopify_sync_setting('shopify_sync_cron_secret'), 'vault-secret', 'vault wins: secret');

-- Vault only (setting cleared).
SELECT set_config('app.settings.supabase_url', '', TRUE);
SELECT set_config('app.settings.shopify_sync_cron_secret', '', TRUE);
SELECT is(public.shopify_sync_setting('supabase_url'), 'https://vault.example.test', 'vault only: url');

-- Replacing a Vault secret takes effect at once.
SELECT vault.update_secret(id, 'vault-secret-2') FROM vault.secrets WHERE name = 'shopify_sync_cron_secret';
SELECT is(public.shopify_sync_setting('shopify_sync_cron_secret'), 'vault-secret-2', 'updated vault secret is read');

-- Empty Vault secret falls through to the setting.
SELECT vault.update_secret(id, ' ') FROM vault.secrets WHERE name = 'shopify_sync_cron_secret';
SELECT set_config('app.settings.shopify_sync_cron_secret', 'setting-secret', TRUE);
SELECT is(public.shopify_sync_setting('shopify_sync_cron_secret'), 'setting-secret', 'blank vault secret falls through to the setting');
SELECT set_config('app.settings.shopify_sync_cron_secret', '', TRUE);
SELECT is(public.shopify_sync_setting('shopify_sync_cron_secret'), NULL, 'blank vault secret and no setting: NULL');

-- Callers without the privilege are refused outright.
SET LOCAL ROLE anon;
SELECT throws_ok($$SELECT public.shopify_sync_setting('supabase_url')$$, '42501', NULL, 'anon is refused');
RESET ROLE;
SET LOCAL ROLE service_role;
SELECT throws_ok($$SELECT public.shopify_sync_setting('supabase_url')$$, '42501', NULL, 'service_role is refused');
RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', TRUE);
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000002', TRUE);
SELECT throws_ok($$SELECT public.shopify_sync_setting('shopify_sync_cron_secret')$$, '42501', NULL, 'a vendor session is refused');
SELECT set_config('request.jwt.claim.sub', 'c3000000-0000-0000-0000-000000000003', TRUE);
SELECT throws_ok($$SELECT public.shopify_sync_setting('shopify_sync_cron_secret')$$, '42501', NULL, 'an employee session is refused');
RESET ROLE;

-- The kick never raises, with either source or neither.
SELECT set_config('app.settings.supabase_url', '', TRUE);
SELECT set_config('app.settings.shopify_sync_cron_secret', '', TRUE);
SELECT vault.update_secret(id, ' ') FROM vault.secrets WHERE name IN ('shopify_sync_supabase_url', 'shopify_sync_cron_secret');
SELECT lives_ok($$SELECT public.kick_shopify_sync_worker()$$, 'kick does not raise with neither source set');
SELECT vault.update_secret(id, 'https://vault.example.test') FROM vault.secrets WHERE name = 'shopify_sync_supabase_url';
SELECT vault.update_secret(id, 'vault-secret') FROM vault.secrets WHERE name = 'shopify_sync_cron_secret';
SELECT lives_ok($$SELECT public.kick_shopify_sync_worker()$$, 'kick does not raise with vault values set');

-- The scheduler: skipped (not an error) where pg_cron / pg_net are missing; the message names both ways.
SELECT matches(public.shopify_sync_schedule_jobs(), '^skipped: ', 'scheduler skips locally');
DO $$
DECLARE
  v_def text := pg_get_functiondef('public.shopify_sync_schedule_jobs()'::regprocedure);
BEGIN
  PERFORM set_config('test.sched_uses_helper', (v_def LIKE '%public.shopify_sync_setting(%')::text, true);
  PERFORM set_config('test.sched_literal', (v_def LIKE '%vault-secret%' OR v_def LIKE '%setting-secret%')::text, true);
  PERFORM set_config('test.sched_both_ways', (v_def LIKE '%Vault%' AND v_def LIKE '%app.settings.%')::text, true);
  PERFORM set_config('test.kick_uses_helper', (pg_get_functiondef('public.kick_shopify_sync_worker()'::regprocedure) LIKE '%public.shopify_sync_setting(%')::text, true);
END $$;
SELECT is(current_setting('test.sched_uses_helper'), 'true', 'scheduler reads values through the helper');
SELECT is(current_setting('test.sched_literal'), 'false', 'scheduler definition holds no literal secret');
SELECT is(current_setting('test.sched_both_ways'), 'true', 'scheduler skip message names Vault and the older setting');
SELECT is(current_setting('test.kick_uses_helper'), 'true', 'kick reads values through the helper');

SELECT * FROM finish();
ROLLBACK;
