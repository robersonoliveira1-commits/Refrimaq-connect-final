-- =============================================================================
-- MIGRATION P0: HARDENING DE SEGURANÇA, INTEGRIDADE, RPCs TRANSACIONAIS E STORAGE
-- =============================================================================
-- Cobre os itens P0: 1 (reforço active), 2, 3, 5, 6 (trava novos duplicados),
-- 18, 20 (banco), 22, 23, 26 (Storage privado), 29 (vitrine ativa/vigente).
-- Baseado no diagnóstico real de produção (08/12/2026).
-- Idempotente: seguro para executar no Supabase SQL Editor.
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 1. FUNÇÕES HELPER DE AUTORIZAÇÃO (EXIGEM CONTA ATIVA) — ITENS 1, 18, 20
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_active_user()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.user_profiles
    WHERE id = auth.uid()
      AND COALESCE(active, false) = true
  );
$$;

CREATE OR REPLACE FUNCTION public.is_active_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.user_profiles
    WHERE id = auth.uid()
      AND role = 'admin'
      AND COALESCE(active, false) = true
  );
$$;

-- -----------------------------------------------------------------------------
-- 2. ITEM 18: BLOQUEAR AUTO-ESCALONAMENTO EM user_profiles (ROLE / ACTIVE)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_protect_user_profiles_role_active()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Permite alterações vindas de service_role / SQL Editor (auth.uid() IS NULL)
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  IF (NEW.role IS DISTINCT FROM OLD.role) OR (NEW.active IS DISTINCT FROM OLD.active) THEN
    IF NOT public.is_active_admin() THEN
      RAISE EXCEPTION 'Acesso negado: somente administradores ativos podem alterar papel (role) ou status (active) de usuários.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_user_profiles_role_active ON public.user_profiles;
CREATE TRIGGER trg_protect_user_profiles_role_active
  BEFORE UPDATE ON public.user_profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_protect_user_profiles_role_active();

-- -----------------------------------------------------------------------------
-- 3. ITEM 5: GARANTIR TABELA financial_audit_logs E RLS AUTENTICADO
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.financial_audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  table_name text NOT NULL,
  record_id uuid,
  action_type text NOT NULL,
  user_name text NOT NULL DEFAULT 'Sistema',
  changes jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.financial_audit_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "financial_audit_logs_auth_select" ON public.financial_audit_logs;
CREATE POLICY "financial_audit_logs_auth_select"
  ON public.financial_audit_logs FOR SELECT TO authenticated
  USING (public.is_active_admin());

DROP POLICY IF EXISTS "financial_audit_logs_auth_insert" ON public.financial_audit_logs;
CREATE POLICY "financial_audit_logs_auth_insert"
  ON public.financial_audit_logs FOR INSERT TO authenticated
  WITH CHECK (public.is_active_user());

-- -----------------------------------------------------------------------------
-- 4. ITEM 23: RESTRINGIR INSERT ANÔNIMO EM service_requests (SOMENTE COLUNAS PÚBLICAS)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_guard_anon_service_request_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.role() = 'anon' THEN
    IF COALESCE(NEW.status, 'novo') <> 'novo'
       OR COALESCE(NEW.internal_notes, '') <> ''
       OR NEW.converted_customer_id IS NOT NULL
       OR NEW.converted_order_id IS NOT NULL THEN
      RAISE EXCEPTION 'Insert anônimo não pode definir status interno, notas internas ou vínculos de conversão.';
    END IF;
    NEW.status := 'novo';
    NEW.internal_notes := '';
    NEW.converted_customer_id := NULL;
    NEW.converted_order_id := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_anon_service_request_insert ON public.service_requests;
CREATE TRIGGER trg_guard_anon_service_request_insert
  BEFORE INSERT ON public.service_requests
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_guard_anon_service_request_insert();

-- -----------------------------------------------------------------------------
-- 5. ITEM 29: VITRINE PÚBLICA (ANON SÓ LÊ PRODUTO ATIVO E BANNER VIGENTE)
-- -----------------------------------------------------------------------------
DROP POLICY IF EXISTS "site_products_public_select" ON public.site_products;
CREATE POLICY "site_products_public_select"
  ON public.site_products FOR SELECT TO anon
  USING (active = true);

DROP POLICY IF EXISTS "site_products_auth_select" ON public.site_products;
CREATE POLICY "site_products_auth_select"
  ON public.site_products FOR SELECT TO authenticated
  USING (public.is_active_user());

DROP POLICY IF EXISTS "site_banners_public_select" ON public.site_banners;
CREATE POLICY "site_banners_public_select"
  ON public.site_banners FOR SELECT TO anon
  USING (
    active = true
    AND (starts_on IS NULL OR starts_on <= (now() AT TIME ZONE 'America/Sao_Paulo')::date)
    AND (ends_on IS NULL OR ends_on >= (now() AT TIME ZONE 'America/Sao_Paulo')::date)
  );

-- -----------------------------------------------------------------------------
-- 6. ITEM 6: BLOQUEAR NOVOS CLIENTES COM CPF/CNPJ DUPLICADO (SEM QUEBRAR LEGADO)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_block_duplicate_customer_document()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_doc text;
BEGIN
  v_doc := regexp_replace(COALESCE(NEW.document, ''), '\D', '', 'g');
  IF v_doc = '' THEN
    RETURN NEW;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.customers c
    WHERE regexp_replace(COALESCE(c.document, ''), '\D', '', 'g') = v_doc
      AND (TG_OP = 'INSERT' OR c.id <> NEW.id)
  ) THEN
    RAISE EXCEPTION 'Já existe um cliente cadastrado com o CPF/CNPJ informado.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_block_duplicate_customer_document ON public.customers;
CREATE TRIGGER trg_block_duplicate_customer_document
  BEFORE INSERT OR UPDATE OF document ON public.customers
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_block_duplicate_customer_document();

-- -----------------------------------------------------------------------------
-- 7. ITEM 22: CONVERSÃO ATÔMICA 1:1 DE VISITA DO SITE EM OS (RPC + UNIQUE)
-- -----------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS uq_service_requests_converted_order
  ON public.service_requests (converted_order_id)
  WHERE converted_order_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.rpc_convert_site_visit_to_os(
  p_request_id uuid,
  p_customer_id uuid,
  p_visit_type text,
  p_diagnosis text,
  p_equipment_type text DEFAULT '',
  p_equipment_brand text DEFAULT '',
  p_equipment_model text DEFAULT ''
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_req public.service_requests%ROWTYPE;
  v_order_id uuid;
  v_user_name text;
BEGIN
  IF NOT public.is_active_user() THEN
    RAISE EXCEPTION 'Usuário inativo ou não autenticado.';
  END IF;

  SELECT full_name INTO v_user_name FROM public.user_profiles WHERE id = auth.uid();

  SELECT * INTO v_req
  FROM public.service_requests
  WHERE id = p_request_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Solicitação de visita não encontrada.';
  END IF;

  IF v_req.status = 'convertido_os' OR v_req.converted_order_id IS NOT NULL THEN
    RAISE EXCEPTION 'Protocolo % já foi convertido em Ordem de Serviço.', v_req.protocol_code;
  END IF;

  INSERT INTO public.service_orders (
    customer_id,
    status,
    status_financeiro,
    visit_type,
    diagnosis,
    equip_type,
    equip_brand,
    equip_model,
    created_at,
    updated_at
  )
  VALUES (
    p_customer_id,
    'Triagem',
    'pendente',
    COALESCE(NULLIF(trim(p_visit_type), ''), 'Corretiva'),
    COALESCE(p_diagnosis, ''),
    COALESCE(p_equipment_type, ''),
    COALESCE(p_equipment_brand, ''),
    COALESCE(p_equipment_model, ''),
    now(),
    now()
  )
  RETURNING id INTO v_order_id;

  UPDATE public.service_requests
  SET status = 'convertido_os',
      converted_customer_id = p_customer_id,
      converted_order_id = v_order_id,
      updated_at = now()
  WHERE id = p_request_id;

  INSERT INTO public.os_stage_history (
    service_order_id, from_status, to_status, changed_by_name, notes
  )
  VALUES (
    v_order_id, '', 'Triagem', COALESCE(v_user_name, 'Sistema'),
    'OS aberta a partir do protocolo do site ' || v_req.protocol_code
  );

  RETURN v_order_id;
END;
$$;

-- -----------------------------------------------------------------------------
-- 8. ITENS 2 E 3: RPCs TRANSACIONAIS DE OS (AVANÇO, CONCLUSÃO, REABERTURA)
--    + GARANTIA DE os_stage_history + TRAVA DE ESTOQUE FOR UPDATE
--    + TRAVA DE NOVOS BOLETOS DUPLICADOS (SEM QUEBRAR LEGADO)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.os_stage_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  service_order_id uuid NOT NULL REFERENCES public.service_orders(id) ON DELETE CASCADE,
  from_status text NOT NULL DEFAULT '',
  to_status text NOT NULL,
  changed_by_name text NOT NULL DEFAULT 'Sistema',
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.os_stage_history ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "os_stage_history_auth_select" ON public.os_stage_history;
CREATE POLICY "os_stage_history_auth_select"
  ON public.os_stage_history FOR SELECT TO authenticated
  USING (public.is_active_user());

DROP POLICY IF EXISTS "os_stage_history_auth_insert" ON public.os_stage_history;
CREATE POLICY "os_stage_history_auth_insert"
  ON public.os_stage_history FOR INSERT TO authenticated
  WITH CHECK (public.is_active_user());

CREATE OR REPLACE FUNCTION public.fn_block_duplicate_active_boleto()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.service_order_id IS NULL OR COALESCE(NEW.status, 'pendente') = 'cancelado' THEN
    RETURN NEW;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.boletos b
    WHERE b.service_order_id = NEW.service_order_id
      AND COALESCE(b.status, 'pendente') <> 'cancelado'
      AND (TG_OP = 'INSERT' OR b.id <> NEW.id)
  ) THEN
    RAISE EXCEPTION 'Já existe um boleto ativo para esta Ordem de Serviço. Reimprima o boleto existente ou cancele o anterior.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_block_duplicate_active_boleto ON public.boletos;
CREATE TRIGGER trg_block_duplicate_active_boleto
  BEFORE INSERT OR UPDATE OF service_order_id, status ON public.boletos
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_block_duplicate_active_boleto();

CREATE OR REPLACE FUNCTION public.rpc_advance_os_stage(
  p_order_id uuid,
  p_next_status text,
  p_diagnosis text DEFAULT NULL,
  p_notes text DEFAULT ''
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order record;
  v_prof record;
  v_diag text;
BEGIN
  SELECT role, full_name, active INTO v_prof
  FROM public.user_profiles
  WHERE id = auth.uid();

  IF NOT FOUND OR COALESCE(v_prof.active, false) = false THEN
    RAISE EXCEPTION 'Conta inativa ou não autorizada.';
  END IF;

  SELECT id, status, diagnosis INTO v_order
  FROM public.service_orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Ordem de Serviço não encontrada.';
  END IF;

  IF p_next_status = 'Concluída' THEN
    RAISE EXCEPTION 'Conclusão de OS exige chamada exclusiva de rpc_finalize_os por administrador.';
  END IF;

  IF v_order.status IN ('Concluída', 'Cancelada') THEN
    RAISE EXCEPTION 'OS em status % não pode avançar etapa diretamente. Use reabertura administrativa.', v_order.status;
  END IF;

  v_diag := COALESCE(NULLIF(trim(COALESCE(p_diagnosis, '')), ''), trim(COALESCE(v_order.diagnosis, '')));
  IF p_next_status = 'Aguardando Conferência' AND v_diag = '' THEN
    RAISE EXCEPTION 'Preencha o diagnóstico técnico antes de enviar para Aguardando Conferência.';
  END IF;

  UPDATE public.service_orders
  SET status = p_next_status,
      diagnosis = CASE WHEN p_diagnosis IS NOT NULL THEN p_diagnosis ELSE diagnosis END,
      updated_at = now()
  WHERE id = p_order_id;

  INSERT INTO public.os_stage_history (
    service_order_id, from_status, to_status, changed_by_name, notes
  )
  VALUES (
    p_order_id, COALESCE(v_order.status, ''), p_next_status,
    COALESCE(v_prof.full_name, 'Operador'), COALESCE(p_notes, '')
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_finalize_os(p_order_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order record;
  v_prof record;
  v_part record;
  v_net_deducted numeric;
  v_delta numeric;
  v_stock_before numeric;
  v_stock_after numeric;
BEGIN
  SELECT role, full_name, active INTO v_prof
  FROM public.user_profiles
  WHERE id = auth.uid();

  IF NOT FOUND OR v_prof.role <> 'admin' OR COALESCE(v_prof.active, false) = false THEN
    RAISE EXCEPTION 'Somente administradores ativos podem concluir uma Ordem de Serviço.';
  END IF;

  SELECT id, status, status_financeiro INTO v_order
  FROM public.service_orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Ordem de Serviço não encontrada.';
  END IF;

  IF v_order.status <> 'Aguardando Conferência' THEN
    RAISE EXCEPTION 'A OS precisa estar em "Aguardando Conferência" para ser concluída (status atual: %).', v_order.status;
  END IF;

  -- Baixa idempotente de estoque com trava FOR UPDATE (inclui saídas, entradas e ajustes)
  FOR v_part IN
    SELECT product_id, MAX(part_name) AS part_name, SUM(COALESCE(quantity, 0)) AS required_qty
    FROM public.service_order_parts
    WHERE service_order_id = p_order_id
      AND product_id IS NOT NULL
    GROUP BY product_id
  LOOP
    SELECT COALESCE(SUM(
      CASE
        WHEN movement_type IN ('saida', 'os') THEN ABS(COALESCE(quantity, 0))
        WHEN movement_type = 'entrada' THEN -ABS(COALESCE(quantity, 0))
        WHEN movement_type = 'ajuste' THEN -(COALESCE(quantity_after, 0) - COALESCE(quantity_before, 0))
        ELSE 0
      END
    ), 0)
    INTO v_net_deducted
    FROM public.stock_movements
    WHERE service_order_id = p_order_id
      AND product_id = v_part.product_id;

    v_delta := v_part.required_qty - v_net_deducted;

    IF v_delta > 0 THEN
      SELECT COALESCE(stock_quantity, 0) INTO v_stock_before
      FROM public.products
      WHERE id = v_part.product_id
      FOR UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Peça % não encontrada no estoque.', v_part.part_name;
      END IF;

      IF v_stock_before < v_delta THEN
        RAISE EXCEPTION 'Saldo insuficiente para a peça "%" (disponível: %, necessário: %).',
          v_part.part_name, v_stock_before, v_delta;
      END IF;

      v_stock_after := v_stock_before - v_delta;

      UPDATE public.products
      SET stock_quantity = v_stock_after,
          updated_at = now()
      WHERE id = v_part.product_id;

      INSERT INTO public.stock_movements (
        product_id, product_name, movement_type, quantity,
        quantity_before, quantity_after, reason, responsible, service_order_id
      )
      VALUES (
        v_part.product_id, v_part.part_name, 'os', v_delta,
        v_stock_before, v_stock_after,
        'Baixa automática na conclusão da OS', COALESCE(v_prof.full_name, 'Admin'), p_order_id
      );
    END IF;
  END LOOP;

  UPDATE public.service_orders
  SET status = 'Concluída',
      data_conclusao = now(),
      updated_at = now()
  WHERE id = p_order_id;

  INSERT INTO public.os_stage_history (
    service_order_id, from_status, to_status, changed_by_name, notes
  )
  VALUES (
    p_order_id, 'Aguardando Conferência', 'Concluída',
    COALESCE(v_prof.full_name, 'Admin'), 'Concluída via conferência administrativa (RPC transacional)'
  );

  INSERT INTO public.financial_audit_logs (
    table_name, record_id, action_type, user_name, changes
  )
  VALUES (
    'service_orders', p_order_id, 'FINALIZE_OS',
    COALESCE(v_prof.full_name, 'Admin'),
    jsonb_build_object('from', 'Aguardando Conferência', 'to', 'Concluída')
  );

  RETURN jsonb_build_object('ok', true, 'order_id', p_order_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_reopen_os(p_order_id uuid, p_reason text)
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
BEGIN
  SELECT role, full_name, active INTO v_prof
  FROM public.user_profiles
  WHERE id = auth.uid();

  IF NOT FOUND OR v_prof.role <> 'admin' OR COALESCE(v_prof.active, false) = false THEN
    RAISE EXCEPTION 'Somente administradores ativos podem reabrir uma Ordem de Serviço.';
  END IF;

  IF trim(COALESCE(p_reason, '')) = '' THEN
    RAISE EXCEPTION 'Justificativa obrigatória para reabertura administrativa da OS.';
  END IF;

  SELECT id, status, status_financeiro, paid_at INTO v_order
  FROM public.service_orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Ordem de Serviço não encontrada.';
  END IF;

  IF v_order.status_financeiro = 'pago' OR v_order.paid_at IS NOT NULL THEN
    RAISE EXCEPTION 'OS já paga: execute o estorno de pagamento antes de reabrir.';
  END IF;

  -- Estorna saldo líquido baixado pela OS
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
        'Estorno de estoque na reabertura da OS: ' || trim(p_reason),
        COALESCE(v_prof.full_name, 'Admin'), p_order_id
      );
    END IF;
  END LOOP;

  UPDATE public.service_orders
  SET status = 'Aguardando Conferência',
      data_conclusao = NULL,
      updated_at = now()
  WHERE id = p_order_id;

  INSERT INTO public.os_stage_history (
    service_order_id, from_status, to_status, changed_by_name, notes
  )
  VALUES (
    p_order_id, COALESCE(v_order.status, ''), 'Aguardando Conferência',
    COALESCE(v_prof.full_name, 'Admin'), 'Reabertura administrativa: ' || trim(p_reason)
  );

  INSERT INTO public.financial_audit_logs (
    table_name, record_id, action_type, user_name, changes
  )
  VALUES (
    'service_orders', p_order_id, 'REOPEN_OS',
    COALESCE(v_prof.full_name, 'Admin'),
    jsonb_build_object('from', v_order.status, 'to', 'Aguardando Conferência', 'reason', trim(p_reason))
  );

  RETURN jsonb_build_object('ok', true, 'order_id', p_order_id);
END;
$$;

-- -----------------------------------------------------------------------------
-- 9. ITEM 26: FECHAR BUCKETS INTERNOS DE STORAGE (PRIVADOS COM LOGIN)
--    Mantém públicos apenas os buckets de vitrine do site público.
-- -----------------------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public)
VALUES
  ('used-items-photos', 'used-items-photos', true),
  ('expenses-attachments', 'expenses-attachments', false)
ON CONFLICT (id) DO NOTHING;

UPDATE storage.buckets
SET public = false
WHERE id IN ('comprovantes', 'service-order-attachments', 'expenses-attachments');

DROP POLICY IF EXISTS "private_buckets_auth_select" ON storage.objects;
CREATE POLICY "private_buckets_auth_select"
  ON storage.objects FOR SELECT TO authenticated
  USING (
    bucket_id IN ('comprovantes', 'service-order-attachments', 'expenses-attachments')
    AND public.is_active_user()
  );

DROP POLICY IF EXISTS "private_buckets_auth_insert" ON storage.objects;
CREATE POLICY "private_buckets_auth_insert"
  ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id IN ('comprovantes', 'service-order-attachments', 'expenses-attachments')
    AND public.is_active_user()
  );

DROP POLICY IF EXISTS "private_buckets_auth_delete" ON storage.objects;
CREATE POLICY "private_buckets_auth_delete"
  ON storage.objects FOR DELETE TO authenticated
  USING (
    bucket_id IN ('comprovantes', 'service-order-attachments', 'expenses-attachments')
    AND public.is_active_admin()
  );

COMMIT;
