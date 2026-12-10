-- The webhook handler records an event row before processing ('received') and finishes it with
-- the final outcome, including handler-level outcomes that never reach the database function.
ALTER TABLE public.shopify_webhook_events
  DROP CONSTRAINT IF EXISTS shopify_webhook_events_outcome_check;

ALTER TABLE public.shopify_webhook_events
  ADD CONSTRAINT shopify_webhook_events_outcome_check
  CHECK (outcome IN ('received', 'applied', 'stale', 'deferred', 'wrong_location',
                     'unknown_item', 'not_enabled', 'paused', 'untracked',
                     'ignored_topic', 'bad_payload', 'error'));
