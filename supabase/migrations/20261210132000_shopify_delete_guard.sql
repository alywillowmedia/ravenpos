-- A synced item cannot be deleted while it has changes that have not reached Shopify.
-- Idempotent: safe to re-apply. Never modifies or deletes existing rows.
--
-- Why: the queue's link to the item is ON DELETE SET NULL, so deleting a synced item with waiting changes left
-- them stranded ("item gone") and they were never delivered. Now such a delete is refused with a message that
-- says what to do. Any other delete (unsynced items, other vendors' items, synced items with nothing waiting)
-- behaves exactly as before. Deleting an item never touches the Shopify product.
--
-- Synced has the single definition: sync_enabled IS TRUE AND consignor_id = public.shopify_sync_consignor_id().
-- Undelivered: pending, sending, failed, needs_review. SECURITY DEFINER because vendors cannot read the queue.

CREATE OR REPLACE FUNCTION public.items_shopify_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF OLD.sync_enabled IS TRUE
     AND OLD.consignor_id = public.shopify_sync_consignor_id()
     AND EXISTS (
       SELECT 1 FROM public.shopify_outbox o
       WHERE o.item_id = OLD.id
         AND o.status IN ('pending', 'sending', 'failed', 'needs_review')
     ) THEN
    RAISE EXCEPTION 'This item has changes that have not reached Shopify yet. Resolve them on the Shopify setup page before deleting.'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION public.items_shopify_delete_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS items_shopify_delete_guard ON public.items;
CREATE TRIGGER items_shopify_delete_guard
  BEFORE DELETE ON public.items
  FOR EACH ROW EXECUTE FUNCTION public.items_shopify_delete_guard();
