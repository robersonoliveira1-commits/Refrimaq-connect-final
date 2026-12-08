-- =============================================================================
-- MIGRATION P1: REGRAS DE NEGÓCIO, INTEGRIDADE OPERACIONAL E HISTÓRICO PROTEGIDO
-- =============================================================================
-- Cobre os itens P1: 7 (validação de enums de OS), 8 (rpc_cancel_os),
-- 9 (paid_at em sales/used_item_sales + trava de amount em boleto pago),
-- 10 (discount_amount em sales), 12 (gallery_urls e item_code em site_products),
-- 28 (ON DELETE RESTRICT para histórico de clientes).
-- Idempotente e seguro para executar no Supabase SQL Editor.
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 1. ITEM 7: VALIDAÇÃO ESTRITA DE STATUS E STATUS_FINANCEIRO EM service_orders
--    (Trigger BEFORE INSERT/UPDATE: bloqueia novos valores inválidos sem quebrar legados)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_validate_service_order_enums()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.status IS NOT NULL AND NEW.status NOT IN (
    'Triagem',
    'Em Diagnóstico',
    'Aguardando Orçamento',
    'Aguardando Aprovação',
    'Aguardando Peça',
    'Aguardando Peças',
    'Em Manutenção',
    'Pronto',
    'Aguardando Conferência',
    'Concluída',
    'Cancelada'
  ) THEN
    RAISE EXCEPTION 'Status de OS inválido: "%".', NEW.status;
  END IF;

  IF NEW.status_financeiro IS NOT NULL AND NEW.status_financeiro NOT IN (
    'pendente',
    'pago',
    'atrasado',
    'cancelada'
  ) THEN
    RAISE EXCEPTION 'Status financeiro de OS inválido: "%".', NEW.status_financeiro;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_service_order_enums ON public.service_orders;
CREATE TRIGGER trg_validate_service_order_enums
  BEFORE INSERT OR UPDATE OF status, status_financeiro ON public.service_orders
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_validate_service_order_enums();

-- -----------------------------------------------------------------------------
-- 2. ITEM 8: RPC TRANSACIONAL DE CANCELAMENTO DE OS (rpc_cancel_os)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_cancel_os(p_order_id uuid, p_reason text DEFAULT '')
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order record;
  v_prof record;
  v_mov record;
  v_stock_before numeric;
  v_stock_after numeric;
  v_reason text;
BEGIN
  SELECT role, full_name, active INTO v_prof
  FROM public.user_profiles
  WHERE id = auth.uid();

  IF NOT FOUND OR v_prof.role <> 'admin' OR COALESCE(v_prof.active, false) = false THEN
    RAISE EXCEPTION 'Somente administradores ativos podem cancelar uma Ordem de Serviço.';
  END IF;

  SELECT id, status, status_financeiro, paid_at INTO v_order
  FROM public.service_orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Ordem de Serviço não encontrada.';
  END IF;

  IF v_order.status_financeiro = 'pago' OR v_order.paid_at IS NOT NULL THEN
    RAISE EXCEPTION 'OS já paga: estorne o pagamento antes de cancelar.';
  END IF;

  v_reason := COALESCE(NULLIF(trim(p_reason), ''), 'Cancelamento administrativo');

  -- Estorna saldo líquido baixado pela OS com trava FOR UPDATE
  FOR v_mov IN
    SELECT product_id, MAX(product_name) AS product_name,
      SUM(
        CASE
          WHEN movement_type IN ('saida', 'os') THEN ABS(COALESCE(quantity, 0))
          WHEN movement_type = 'entrada' THEN -ABS(COALESCE(quantity, 0))
          WHEN movement_type = 'ajuste' THEN -(COALESCE(quantity_after, 0) - COALESCE(quantity_before, 0))
          ELSE 0
        END
      ) AS net_deducted
    FROM public.stock_movements
    WHERE service_order_id = p_order_id
      AND product_id IS NOT NULL
    GROUP BY product_id
    HAVING SUM(
      CASE
        WHEN movement_type IN ('saida', 'os') THEN ABS(COALESCE(quantity, 0))
        WHEN movement_type = 'entrada' THEN -ABS(COALESCE(quantity, 0))
        WHEN movement_type = 'ajuste' THEN -(COALESCE(quantity_after, 0) - COALESCE(quantity_before, 0))
        ELSE 0
      END
    ) > 0
  LOOP
    SELECT COALESCE(stock_quantity, 0) INTO v_stock_before
    FROM public.products
    WHERE id = v_mov.product_id
    FOR UPDATE;

    IF FOUND THEN
      v_stock_after := v_stock_before + v_mov.net_deducted;
      UPDATE public.products
      SET stock_quantity = v_stock_after, updated_at = now()
      WHERE id = v_mov.product_id;

      INSERT INTO public.stock_movements (
        product_id, product_name, movement_type, quantity,
        quantity_before, quantity_after, reason, responsible, service_order_id
      )
      VALUES (
        v_mov.product_id, v_mov.product_name, 'entrada', v_mov.net_deducted,
        v_stock_before, v_stock_after,
        'Retorno de estoque por cancelamento da OS: ' || v_reason,
        COALESCE(v_prof.full_name, 'Admin'), p_order_id
      );
    END IF;
  END LOOP;

  UPDATE public.service_orders
  SET status = 'Cancelada',
      status_financeiro = 'cancelada',
      paid_at = NULL,
      updated_at = now()
  WHERE id = p_order_id;

  UPDATE public.boletos
  SET status = 'cancelado',
      notes = COALESCE(notes || ' | ', '') || 'Boleto cancelado devido ao cancelamento da OS'
  WHERE service_order_id = p_order_id
    AND COALESCE(status, 'pendente') <> 'pago';

  INSERT INTO public.os_stage_history (
    service_order_id, from_status, to_status, changed_by_name, notes
  )
  VALUES (
    p_order_id, COALESCE(v_order.status, ''), 'Cancelada',
    COALESCE(v_prof.full_name, 'Admin'), v_reason
  );

  INSERT INTO public.financial_audit_logs (
    table_name, record_id, action_type, user_name, changes
  )
  VALUES (
    'service_orders', p_order_id, 'CANCEL_OS',
    COALESCE(v_prof.full_name, 'Admin'),
    jsonb_build_object('from', v_order.status, 'to', 'Cancelada', 'reason', v_reason)
  );

  RETURN jsonb_build_object('ok', true, 'order_id', p_order_id);
END;
$$;

-- -----------------------------------------------------------------------------
-- 3. ITEM 9 & 10: COLUNAS paid_at E discount_amount + TRAVA DE BOLETO PAGO
-- -----------------------------------------------------------------------------
ALTER TABLE public.sales
  ADD COLUMN IF NOT EXISTS discount_amount numeric NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS paid_at timestamptz;

ALTER TABLE public.used_item_sales
  ADD COLUMN IF NOT EXISTS paid_at timestamptz;

CREATE OR REPLACE FUNCTION public.fn_lock_paid_boleto_amount()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF OLD.status = 'pago' AND NEW.amount IS DISTINCT FROM OLD.amount THEN
    RAISE EXCEPTION 'Não é permitido alterar o valor de um boleto já pago.';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_lock_paid_boleto_amount ON public.boletos;
CREATE TRIGGER trg_lock_paid_boleto_amount
  BEFORE UPDATE OF amount ON public.boletos
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_lock_paid_boleto_amount();

-- -----------------------------------------------------------------------------
-- 4. ITEM 12: COLUNAS NATIVAS gallery_urls E item_code EM site_products
-- -----------------------------------------------------------------------------
ALTER TABLE public.site_products
  ADD COLUMN IF NOT EXISTS gallery_urls text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS item_code text NOT NULL DEFAULT '';

-- -----------------------------------------------------------------------------
-- 5. ITEM 28: PROTEGER HISTÓRICO DE CLIENTES (CONVERTER ON DELETE CASCADE -> RESTRICT)
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT
      con.conname AS constraint_name,
      rel.relname AS table_name,
      att.attname AS column_name
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    JOIN pg_class frel ON frel.oid = con.confrelid
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
    WHERE con.contype = 'f'
      AND nsp.nspname = 'public'
      AND frel.relname = 'customers'
      AND con.confdeltype = 'c' -- CASCADE
      AND rel.relname IN (
        'contacts',
        'contact_schedules',
        'customer_products',
        'service_orders',
        'sales',
        'sales_budgets',
        'route_stops',
        'customer_equipments'
      )
  LOOP
    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I', r.table_name, r.constraint_name);
    EXECUTE format(
      'ALTER TABLE public.%I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES public.customers(id) ON DELETE RESTRICT',
      r.table_name,
      r.constraint_name,
      r.column_name
    );
  END LOOP;
END;
$$;

COMMIT;
