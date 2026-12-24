-- =============================================================================
-- MIGRATION: MÓDULO PAGAMENTOS DE TÉCNICOS (EXCLUSIVO ADMIN)
-- =============================================================================
-- Cria as tabelas technician_payments e technician_payment_items, índice único
-- parcial de exclusividade de OS (R8), trigger de updated_at, trigger de estorno
-- automático em pagamentos pendentes (R10), bucket privado technician-payments
-- e políticas RLS exclusivas para administradores ativos (sem acesso anon ou
-- technician).
-- Idempotente: seguro para executar no Supabase SQL Editor.
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 1. TABELA technician_payments
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.technician_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  technician_id uuid NOT NULL REFERENCES public.user_profiles(id) ON DELETE RESTRICT,
  period_start date NOT NULL,
  period_end date NOT NULL,
  labor_total numeric(12,2) NOT NULL DEFAULT 0,
  tech_percent numeric(5,2) NOT NULL DEFAULT 70,
  workshop_percent numeric(5,2) NOT NULL DEFAULT 30,
  amount_due numeric(12,2) NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'pendente'
    CHECK (status IN ('pendente', 'pago', 'assinado', 'cancelado')),
  due_date date,
  paid_at timestamptz,
  payment_method text
    CHECK (payment_method IS NULL OR payment_method IN ('pix', 'transferencia', 'dinheiro', 'outro')),
  transfer_receipt_url text,
  receipt_pdf_url text,
  signature_url text,
  signed_at timestamptz,
  notes text,
  expense_id uuid REFERENCES public.expenses(id) ON DELETE SET NULL,
  created_by uuid REFERENCES public.user_profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_technician_payments_technician_id
  ON public.technician_payments (technician_id);

CREATE INDEX IF NOT EXISTS idx_technician_payments_status
  ON public.technician_payments (status);

CREATE INDEX IF NOT EXISTS idx_technician_payments_period
  ON public.technician_payments (period_start, period_end);

-- -----------------------------------------------------------------------------
-- 2. TABELA technician_payment_items + ÍNDICE ÚNICO PARCIAL (R8)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.technician_payment_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id uuid NOT NULL REFERENCES public.technician_payments(id) ON DELETE CASCADE,
  service_order_id uuid REFERENCES public.service_orders(id) ON DELETE RESTRICT,
  labor_cost_snapshot numeric(12,2) NOT NULL DEFAULT 0,
  description text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_technician_payment_items_payment_id
  ON public.technician_payment_items (payment_id);

-- R8: Uma OS só pode compor UM pagamento ativo (ao cancelar, os itens são removidos).
CREATE UNIQUE INDEX IF NOT EXISTS uq_technician_payment_items_service_order
  ON public.technician_payment_items (service_order_id)
  WHERE service_order_id IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 3. TRIGGER DE updated_at EM technician_payments
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_touch_technician_payments_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_technician_payments_updated_at ON public.technician_payments;
CREATE TRIGGER trg_technician_payments_updated_at
  BEFORE UPDATE ON public.technician_payments
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_touch_technician_payments_updated_at();

-- -----------------------------------------------------------------------------
-- 4. TRIGGER R10: ESTORNO DE OS REMOVE ITEM DE PAGAMENTO 'pendente' E RECALCULA
--    Se o pagamento já estiver 'pago' ou 'assinado', nada muda automaticamente
--    (o módulo exibe Alerta de Divergência).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_sync_technician_payment_on_os_reversal()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_item record;
  v_new_labor numeric(12,2);
  v_new_due numeric(12,2);
  v_user_name text;
BEGIN
  -- Atua apenas quando a OS deixou de estar paga pelo cliente
  IF COALESCE(OLD.status_financeiro, '') = 'pago'
     AND (COALESCE(NEW.status_financeiro, '') <> 'pago' OR NEW.paid_at IS NULL) THEN

    SELECT COALESCE(full_name, 'Sistema') INTO v_user_name
    FROM public.user_profiles
    WHERE id = auth.uid();

    FOR v_item IN
      SELECT
        tpi.id AS item_id,
        tpi.payment_id,
        tpi.labor_cost_snapshot,
        tp.status AS payment_status,
        tp.tech_percent,
        tp.labor_total AS old_labor_total,
        tp.amount_due AS old_amount_due
      FROM public.technician_payment_items tpi
      JOIN public.technician_payments tp ON tp.id = tpi.payment_id
      WHERE tpi.service_order_id = NEW.id
        AND tp.status = 'pendente'
      FOR UPDATE OF tp
    LOOP
      DELETE FROM public.technician_payment_items
      WHERE id = v_item.item_id;

      SELECT COALESCE(SUM(labor_cost_snapshot), 0)::numeric(12,2)
      INTO v_new_labor
      FROM public.technician_payment_items
      WHERE payment_id = v_item.payment_id;

      v_new_due := ROUND(v_new_labor * (COALESCE(v_item.tech_percent, 70) / 100.0), 2);

      UPDATE public.technician_payments
      SET labor_total = v_new_labor,
          amount_due = v_new_due,
          updated_at = now()
      WHERE id = v_item.payment_id;

      INSERT INTO public.financial_audit_logs (
        table_name,
        record_id,
        action_type,
        user_name,
        changes
      )
      VALUES (
        'technician_payments',
        v_item.payment_id,
        'update',
        COALESCE(v_user_name, 'Sistema'),
        jsonb_build_object(
          'action', 'auto_remove_reversed_os_from_pending_payment',
          'service_order_id', NEW.id,
          'order_number', NEW.order_number,
          'removed_labor_cost', v_item.labor_cost_snapshot,
          'old_labor_total', v_item.old_labor_total,
          'new_labor_total', v_new_labor,
          'old_amount_due', v_item.old_amount_due,
          'new_amount_due', v_new_due
        )
      );
    END LOOP;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_technician_payment_on_os_reversal ON public.service_orders;
CREATE TRIGGER trg_sync_technician_payment_on_os_reversal
  AFTER UPDATE OF status_financeiro, paid_at ON public.service_orders
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_sync_technician_payment_on_os_reversal();

-- -----------------------------------------------------------------------------
-- 5. RLS EXCLUSIVO PARA ADMINISTRADORES ATIVOS (SEM ACESSO ANON OU TECHNICIAN)
-- -----------------------------------------------------------------------------
ALTER TABLE public.technician_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.technician_payment_items ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "technician_payments_admin_all" ON public.technician_payments;
CREATE POLICY "technician_payments_admin_all"
  ON public.technician_payments
  FOR ALL
  TO authenticated
  USING (public.is_active_admin())
  WITH CHECK (public.is_active_admin());

DROP POLICY IF EXISTS "technician_payment_items_admin_all" ON public.technician_payment_items;
CREATE POLICY "technician_payment_items_admin_all"
  ON public.technician_payment_items
  FOR ALL
  TO authenticated
  USING (public.is_active_admin())
  WITH CHECK (public.is_active_admin());

-- -----------------------------------------------------------------------------
-- 6. BUCKET PRIVADO DE STORAGE: technician-payments
--    Pastas: receipts/, signatures/, recibos/
-- -----------------------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public)
VALUES ('technician-payments', 'technician-payments', false)
ON CONFLICT (id) DO UPDATE SET public = false;

DROP POLICY IF EXISTS "technician_payments_bucket_admin_select" ON storage.objects;
CREATE POLICY "technician_payments_bucket_admin_select"
  ON storage.objects FOR SELECT TO authenticated
  USING (
    bucket_id = 'technician-payments'
    AND public.is_active_admin()
  );

DROP POLICY IF EXISTS "technician_payments_bucket_admin_insert" ON storage.objects;
CREATE POLICY "technician_payments_bucket_admin_insert"
  ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'technician-payments'
    AND public.is_active_admin()
  );

DROP POLICY IF EXISTS "technician_payments_bucket_admin_update" ON storage.objects;
CREATE POLICY "technician_payments_bucket_admin_update"
  ON storage.objects FOR UPDATE TO authenticated
  USING (
    bucket_id = 'technician-payments'
    AND public.is_active_admin()
  )
  WITH CHECK (
    bucket_id = 'technician-payments'
    AND public.is_active_admin()
  );

DROP POLICY IF EXISTS "technician_payments_bucket_admin_delete" ON storage.objects;
CREATE POLICY "technician_payments_bucket_admin_delete"
  ON storage.objects FOR DELETE TO authenticated
  USING (
    bucket_id = 'technician-payments'
    AND public.is_active_admin()
  );

COMMIT;
