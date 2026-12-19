-- Packs: sales and adjustments move pack stock onto the single.
-- Idempotent: safe to re-apply (CREATE OR REPLACE only; no data is touched).
--   create_pos_sale_with_items: latest definition 20261210126000_synced_items_sell_below_zero.sql. Only the
--     stock step changed: each sold item is mapped through resolve_stock_target and grouped by target, the
--     targets are locked in id order first, and the expected count is the number of distinct targets.
--     The sale lines keep the item that was sold (the pack).
--   adjust_synced_item_quantity: latest definition 20261210130000_shopify_adjust_request_id.sql. The passed
--     item is read without a lock, its target is resolved and locked, access and sync checks run on both,
--     both replay checks compare the resolved target and delta, and the answer is the passed item's count.
-- After this, neither function updates an active pack row directly; items_pack_refresh derives it.

CREATE OR REPLACE FUNCTION public.create_pos_sale_with_items(
  p_sale JSONB,
  p_sale_items JSONB
)
RETURNS public.sales
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  inserted_sale public.sales%ROWTYPE;
  inserted_item_count INTEGER;
  expected_inventory_item_count INTEGER;
  decremented_inventory_item_count INTEGER;
  v_is_tender_payload BOOLEAN := COALESCE(p_sale->>'tenders_version', '') = '2';
  v_customer_id UUID := NULLIF(p_sale->>'customer_id', '')::UUID;
  v_total NUMERIC := ROUND(COALESCE(NULLIF(p_sale->>'total', '')::NUMERIC, 0), 2);
  v_payment_method TEXT := COALESCE(NULLIF(p_sale->>'payment_method', ''), 'cash');
  v_breakdown JSONB := CASE
    WHEN jsonb_typeof(p_sale->'payment_breakdown') = 'array' THEN p_sale->'payment_breakdown'
    ELSE NULL
  END;
  v_store_credit_used NUMERIC := ROUND(COALESCE(NULLIF(p_sale->>'store_credit_used', '')::NUMERIC, 0), 2);
  v_gift_card_used NUMERIC := ROUND(COALESCE(NULLIF(p_sale->>'gift_card_used', '')::NUMERIC, 0), 2);
  v_clean_breakdown JSONB := '[]'::JSONB;
  v_entry JSONB;
  v_method TEXT;
  v_amount NUMERIC;
  v_tender_sum NUMERIC := 0;
  v_gift_card public.gift_cards%ROWTYPE;
  v_code TEXT;
BEGIN
  IF NOT public.is_ravenpos_app_actor() THEN
    RAISE EXCEPTION 'Not authorized to create POS sales.'
      USING ERRCODE = '42501';
  END IF;

  IF jsonb_typeof(p_sale) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'POS sale payload must be a JSON object.'
      USING ERRCODE = '22023';
  END IF;

  IF jsonb_typeof(p_sale_items) IS DISTINCT FROM 'array'
     OR jsonb_array_length(p_sale_items) = 0 THEN
    RAISE EXCEPTION 'POS sale must include at least one sale item.'
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_sale_items) AS item_payload
    WHERE COALESCE(NULLIF(item_payload->>'quantity', '')::INTEGER, 1) <= 0
  ) THEN
    RAISE EXCEPTION 'POS sale item quantities must be greater than zero.'
      USING ERRCODE = '23514';
  END IF;

  IF v_is_tender_payload THEN
    -- Current POS: the breakdown is the source of truth and balances are
    -- deducted here, after the sale row exists.
    v_store_credit_used := 0;
    v_gift_card_used := 0;

    FOR v_entry IN SELECT * FROM jsonb_array_elements(COALESCE(v_breakdown, '[]'::JSONB))
    LOOP
      v_method := v_entry->>'method';
      v_amount := ROUND(COALESCE(NULLIF(v_entry->>'amount', '')::NUMERIC, 0), 2);

      IF v_method NOT IN ('cash', 'check', 'card', 'store_credit', 'gift_card') THEN
        RAISE EXCEPTION 'Unknown payment method: %', v_method USING ERRCODE = '22023';
      END IF;
      IF v_amount < 0 THEN
        RAISE EXCEPTION 'Payment amounts cannot be negative.' USING ERRCODE = '23514';
      END IF;
      CONTINUE WHEN v_amount = 0;

      IF v_method = 'store_credit' THEN
        IF v_customer_id IS NULL THEN
          RAISE EXCEPTION 'Store credit requires a customer on the sale.' USING ERRCODE = '23514';
        END IF;
        v_store_credit_used := v_store_credit_used + v_amount;
        v_entry := jsonb_build_object(
          'method', 'store_credit',
          'amount', v_amount,
          'consignor_id', NULLIF(v_entry->>'consignor_id', '')
        );
      ELSIF v_method = 'gift_card' THEN
        v_code := UPPER(TRIM(COALESCE(v_entry->>'gift_card_code', '')));
        SELECT * INTO v_gift_card
        FROM public.gift_cards
        WHERE (NULLIF(v_entry->>'gift_card_id', '') IS NOT NULL AND id = (v_entry->>'gift_card_id')::UUID)
           OR (v_code <> '' AND code = v_code)
        LIMIT 1;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'Gift card not found' USING ERRCODE = '23514';
        END IF;
        v_gift_card_used := v_gift_card_used + v_amount;
        -- Never persist the full code on the sale; it is the bearer secret.
        v_entry := jsonb_build_object(
          'method', 'gift_card',
          'amount', v_amount,
          'gift_card_id', v_gift_card.id,
          'code_last4', RIGHT(v_gift_card.code, 4)
        );
      ELSE
        v_entry := v_entry || jsonb_build_object('amount', v_amount);
      END IF;

      v_tender_sum := v_tender_sum + v_amount;
      v_clean_breakdown := v_clean_breakdown || jsonb_build_array(v_entry);
    END LOOP;

    IF ABS(v_tender_sum - v_total) > 0.005 THEN
      RAISE EXCEPTION 'Payments (%) do not add up to the sale total (%).', v_tender_sum, v_total
        USING ERRCODE = '23514';
    END IF;

    v_breakdown := CASE WHEN jsonb_array_length(v_clean_breakdown) > 0 THEN v_clean_breakdown ELSE NULL END;
    v_payment_method := CASE
      WHEN jsonb_array_length(v_clean_breakdown) = 1 THEN v_clean_breakdown->0->>'method'
      WHEN jsonb_array_length(v_clean_breakdown) > 1 THEN 'split'
      ELSE v_payment_method
    END;
  ELSIF v_store_credit_used > 0 OR v_gift_card_used > 0 THEN
    -- Older POS builds already deducted balances before calling this function
    -- and sent the remainder as total. Store the sale in the current shape.
    v_clean_breakdown := '[]'::JSONB;
    IF v_store_credit_used > 0 THEN
      v_clean_breakdown := v_clean_breakdown || jsonb_build_array(jsonb_build_object(
        'method', 'store_credit', 'amount', v_store_credit_used, 'consignor_id', NULL
      ));
    END IF;
    IF v_gift_card_used > 0 THEN
      v_clean_breakdown := v_clean_breakdown || jsonb_build_array(jsonb_build_object(
        'method', 'gift_card', 'amount', v_gift_card_used
      ));
    END IF;
    IF v_payment_method = 'split' AND v_breakdown IS NOT NULL THEN
      v_clean_breakdown := v_clean_breakdown || v_breakdown;
    ELSIF v_total > 0 THEN
      v_clean_breakdown := v_clean_breakdown || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
        'method', v_payment_method,
        'amount', v_total,
        'tendered', CASE WHEN v_payment_method = 'cash' THEN NULLIF(p_sale->>'cash_tendered', '')::NUMERIC END,
        'change', CASE WHEN v_payment_method = 'cash' THEN NULLIF(p_sale->>'change_given', '')::NUMERIC END,
        'check_number', CASE WHEN v_payment_method = 'check' THEN NULLIF(p_sale->>'check_number', '') END,
        'stripe_payment_intent_id', CASE WHEN v_payment_method = 'card' THEN NULLIF(p_sale->>'stripe_payment_intent_id', '') END
      )));
    END IF;

    v_total := ROUND(v_total + v_store_credit_used + v_gift_card_used, 2);
    v_breakdown := v_clean_breakdown;
    v_payment_method := CASE
      WHEN jsonb_array_length(v_clean_breakdown) = 1 THEN v_clean_breakdown->0->>'method'
      ELSE 'split'
    END;
  END IF;

  INSERT INTO public.sales (
    id,
    completed_at,
    subtotal,
    tax_amount,
    total,
    cash_tendered,
    change_given,
    customer_id,
    payment_method,
    stripe_payment_intent_id,
    processed_by_employee,
    discounts,
    discount_total,
    store_credit_used,
    card_fee_amount,
    cash_rounding,
    gift_card_used,
    check_number,
    processed_by_user,
    payment_breakdown
  )
  VALUES (
    COALESCE(NULLIF(p_sale->>'id', '')::UUID, gen_random_uuid()),
    COALESCE(NULLIF(p_sale->>'completed_at', '')::TIMESTAMPTZ, NOW()),
    NULLIF(p_sale->>'subtotal', '')::NUMERIC,
    NULLIF(p_sale->>'tax_amount', '')::NUMERIC,
    v_total,
    NULLIF(p_sale->>'cash_tendered', '')::NUMERIC,
    NULLIF(p_sale->>'change_given', '')::NUMERIC,
    v_customer_id,
    v_payment_method,
    NULLIF(p_sale->>'stripe_payment_intent_id', ''),
    NULLIF(p_sale->>'processed_by_employee', '')::UUID,
    COALESCE(p_sale->'discounts', '[]'::JSONB),
    COALESCE(NULLIF(p_sale->>'discount_total', '')::NUMERIC, 0),
    v_store_credit_used,
    COALESCE(NULLIF(p_sale->>'card_fee_amount', '')::NUMERIC, 0),
    COALESCE(NULLIF(p_sale->>'cash_rounding', '')::NUMERIC, 0),
    v_gift_card_used,
    NULLIF(p_sale->>'check_number', ''),
    NULLIF(p_sale->>'processed_by_user', '')::UUID,
    v_breakdown
  )
  RETURNING * INTO inserted_sale;

  IF v_is_tender_payload AND v_breakdown IS NOT NULL THEN
    FOR v_entry IN SELECT * FROM jsonb_array_elements(v_breakdown)
    LOOP
      IF v_entry->>'method' = 'store_credit' THEN
        PERFORM public.apply_store_credit_change(
          v_customer_id,
          NULLIF(v_entry->>'consignor_id', '')::UUID,
          -((v_entry->>'amount')::NUMERIC),
          'sale_redemption',
          inserted_sale.id
        );
      ELSIF v_entry->>'method' = 'gift_card' THEN
        PERFORM public.apply_gift_card_change(
          (v_entry->>'gift_card_id')::UUID,
          -((v_entry->>'amount')::NUMERIC),
          'sale_redemption',
          inserted_sale.id
        );
      END IF;
    END LOOP;
  END IF;

  -- Lock every stock row this cart moves, in id order: the single behind a pack, never the pack.
  -- (The pack's own count is recomputed by items_pack_refresh, which locks packs in id order.)
  PERFORM 1
  FROM public.items AS locked
  WHERE locked.id IN (
    SELECT target.target_item_id
    FROM jsonb_array_elements(p_sale_items) AS item_payload
    CROSS JOIN LATERAL public.resolve_stock_target(NULLIF(item_payload->>'item_id', '')::UUID, 1) AS target
    WHERE NULLIF(item_payload->>'item_id', '') IS NOT NULL
  )
  ORDER BY locked.id
  FOR UPDATE;

  PERFORM set_config('ravenpos.quantity_reason', 'sale', true);

  WITH sale_item_quantities AS (
    SELECT
      NULLIF(item_payload->>'item_id', '')::UUID AS item_id,
      SUM(COALESCE(NULLIF(item_payload->>'quantity', '')::INTEGER, 1))::INTEGER AS quantity_sold
    FROM jsonb_array_elements(p_sale_items) AS item_payload
    WHERE NULLIF(item_payload->>'item_id', '') IS NOT NULL
    GROUP BY NULLIF(item_payload->>'item_id', '')::UUID
  ),
  -- A pack sells from its single: movement x pack size. Everything else is its own target.
  -- Items that do not exist yield no row (as before), so they never count as expected.
  existing_sale_item_quantities AS (
    SELECT target.target_item_id AS item_id,
           SUM(target.target_quantity)::INTEGER AS quantity_sold
    FROM sale_item_quantities
    CROSS JOIN LATERAL public.resolve_stock_target(sale_item_quantities.item_id, sale_item_quantities.quantity_sold) AS target
    GROUP BY target.target_item_id
  ),
  updated_items AS (
    UPDATE public.items AS item
    SET quantity = item.quantity - existing_sale_item_quantities.quantity_sold
    FROM existing_sale_item_quantities
    WHERE item.id = existing_sale_item_quantities.item_id
      AND (item.quantity >= existing_sale_item_quantities.quantity_sold OR (item.sync_enabled IS TRUE AND item.consignor_id = public.shopify_sync_consignor_id()))
    RETURNING item.id
  )
  SELECT
    (SELECT COUNT(*) FROM existing_sale_item_quantities),
    (SELECT COUNT(*) FROM updated_items)
  INTO expected_inventory_item_count, decremented_inventory_item_count;

  PERFORM set_config('ravenpos.quantity_reason', '', true);

  IF decremented_inventory_item_count <> expected_inventory_item_count THEN
    RAISE EXCEPTION 'Insufficient inventory for one or more POS sale items.'
      USING ERRCODE = '23514';
  END IF;

  INSERT INTO public.sale_items (
    id,
    sale_id,
    item_id,
    consignor_id,
    sku,
    name,
    price,
    quantity,
    commission_split,
    consignor_pays_card_fee,
    discount_type,
    discount_value,
    discount_amount,
    discount_reason
  )
  SELECT
    COALESCE(NULLIF(item_payload->>'id', '')::UUID, gen_random_uuid()),
    inserted_sale.id,
    existing_item.id,
    NULLIF(item_payload->>'consignor_id', '')::UUID,
    item_payload->>'sku',
    item_payload->>'name',
    NULLIF(item_payload->>'price', '')::NUMERIC,
    COALESCE(NULLIF(item_payload->>'quantity', '')::INTEGER, 1),
    NULLIF(item_payload->>'commission_split', '')::NUMERIC,
    COALESCE(NULLIF(item_payload->>'consignor_pays_card_fee', '')::BOOLEAN, FALSE),
    NULLIF(item_payload->>'discount_type', ''),
    NULLIF(item_payload->>'discount_value', '')::NUMERIC,
    COALESCE(NULLIF(item_payload->>'discount_amount', '')::NUMERIC, 0),
    NULLIF(item_payload->>'discount_reason', '')
  FROM jsonb_array_elements(p_sale_items) AS item_payload
  LEFT JOIN public.items AS existing_item
    ON existing_item.id = NULLIF(item_payload->>'item_id', '')::UUID;

  GET DIAGNOSTICS inserted_item_count = ROW_COUNT;

  IF inserted_item_count <> jsonb_array_length(p_sale_items) THEN
    RAISE EXCEPTION 'POS sale item count mismatch. Expected %, inserted %.',
      jsonb_array_length(p_sale_items),
      inserted_item_count
      USING ERRCODE = '23514';
  END IF;

  RETURN inserted_sale;
END;
$$;

REVOKE ALL ON FUNCTION public.create_pos_sale_with_items(JSONB, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.create_pos_sale_with_items(JSONB, JSONB) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.adjust_synced_item_quantity(
  p_item_id uuid,
  p_delta integer,
  p_reason text,
  p_request_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_item public.items%ROWTYPE;
  v_target public.items%ROWTYPE;
  v_target_id uuid;
  v_target_delta integer;
  v_new integer;
  v_prior record;
BEGIN
  IF p_reason IS NULL OR p_reason NOT IN ('manual_edit', 'bulk_edit', 'scan_inventory', 'refund_restock') THEN
    RAISE EXCEPTION 'Invalid adjustment reason: must be one of manual_edit, bulk_edit, scan_inventory, refund_restock'
      USING ERRCODE = '22023';
  END IF;
  IF p_request_id IS NULL THEN
    RAISE EXCEPTION 'A request id is required'
      USING ERRCODE = '22023';
  END IF;

  -- Read the item passed in without a lock, resolve where the stock really moves, then lock that row
  -- (the single, for an active pack). The single is always locked first; its packs follow in id order
  -- inside items_pack_refresh.
  SELECT * INTO v_item FROM public.items WHERE id = p_item_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Not allowed';
  END IF;

  IF NOT (
    public.is_admin()
    OR public.current_employee_id() IS NOT NULL
    OR (public.get_user_role() = 'vendor'
        AND public.get_user_consignor_id() IS NOT DISTINCT FROM v_item.consignor_id)
  ) THEN
    RAISE EXCEPTION 'Not allowed';
  END IF;

  -- A zero delta is checked before resolving: the resolved delta would be zero too.
  SELECT r.target_item_id, r.target_quantity INTO v_target_id, v_target_delta
  FROM public.resolve_stock_target(p_item_id, COALESCE(p_delta, 0)) r;

  SELECT * INTO v_target FROM public.items WHERE id = v_target_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Not allowed';
  END IF;

  IF v_target.id IS DISTINCT FROM v_item.id AND NOT (
    public.is_admin()
    OR public.current_employee_id() IS NOT NULL
    OR (public.get_user_role() = 'vendor'
        AND public.get_user_consignor_id() IS NOT DISTINCT FROM v_target.consignor_id)
  ) THEN
    RAISE EXCEPTION 'Not allowed';
  END IF;

  -- Already applied under this request id: change nothing, report the passed item's current count.
  -- The queue row is on the resolved target with the resolved delta.
  SELECT o.item_id, o.delta INTO v_prior FROM public.shopify_outbox o WHERE o.request_id = p_request_id;
  IF FOUND THEN
    IF v_prior.item_id IS DISTINCT FROM v_target.id OR v_prior.delta IS DISTINCT FROM v_target_delta THEN
      RAISE EXCEPTION 'Request id reused for a different change'
        USING ERRCODE = '22023';
    END IF;
    RETURN jsonb_build_object('quantity',
      (SELECT i.quantity FROM public.items i WHERE i.id = p_item_id), 'replayed', true);
  END IF;

  IF v_item.sync_enabled IS NOT TRUE
     OR v_item.consignor_id IS DISTINCT FROM public.shopify_sync_consignor_id()
     OR v_target.sync_enabled IS NOT TRUE
     OR v_target.consignor_id IS DISTINCT FROM public.shopify_sync_consignor_id() THEN
    RAISE EXCEPTION 'Item is not synced with Shopify';
  END IF;
  IF p_delta IS NULL OR p_delta = 0 THEN
    RAISE EXCEPTION 'Adjustment cannot be zero';
  END IF;

  BEGIN
    PERFORM set_config('ravenpos.quantity_reason', COALESCE(p_reason, ''), true);
    PERFORM set_config('ravenpos.quantity_request_id', p_request_id::text, true);
    UPDATE public.items SET quantity = COALESCE(quantity, 0) + v_target_delta WHERE id = v_target.id;
    SELECT i.quantity INTO v_new FROM public.items i WHERE i.id = p_item_id;
    PERFORM set_config('ravenpos.quantity_request_id', '', true);
    PERFORM set_config('ravenpos.quantity_reason', '', true);
  EXCEPTION WHEN unique_violation THEN
    -- Another call with the same id committed first (the block's changes, settings included, are undone).
    SELECT o.item_id, o.delta INTO v_prior FROM public.shopify_outbox o WHERE o.request_id = p_request_id;
    IF NOT FOUND OR v_prior.item_id IS DISTINCT FROM v_target.id OR v_prior.delta IS DISTINCT FROM v_target_delta THEN
      RAISE EXCEPTION 'Request id reused for a different change'
        USING ERRCODE = '22023';
    END IF;
    RETURN jsonb_build_object(
      'quantity', (SELECT i.quantity FROM public.items i WHERE i.id = p_item_id),
      'replayed', true);
  END;
  RETURN jsonb_build_object('quantity', v_new, 'replayed', false);
END;
$$;

REVOKE ALL ON FUNCTION public.adjust_synced_item_quantity(uuid, integer, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.adjust_synced_item_quantity(uuid, integer, text, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.adjust_synced_item_quantity(uuid, integer, text, uuid) TO service_role;
