-- =============================================================================
-- MIGRATION: PREVENÇÃO DE DUPLICIDADE DE EQUIPAMENTOS POR CLIENTE (S/N)
-- =============================================================================
-- 1. Função imutável normalize_equip_serial(text) — normaliza caixa/espaços/hífens
--    e ignora placeholders genéricos ('S/N', 'SN', 'Sem série', 'N/A').
-- 2. Mescla segura de eventuais duplicatas antigas com mesmo serial normalizado
--    (reapontando service_orders.equipment_id para o cadastro mais antigo).
-- 3. Índice único parcial por (customer_id, normalize_equip_serial(equip_serial))
--    para impedir novas duplicações no nível do banco.
-- Idempotente: seguro para executar no Supabase SQL Editor.
-- =============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.normalize_equip_serial(raw text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  cleaned text;
BEGIN
  cleaned := UPPER(REGEXP_REPLACE(TRIM(COALESCE(raw, '')), '[\s\-./_]+', '', 'g'));
  IF cleaned = '' OR cleaned IN (
    'SN', 'SEM', 'SEMSERIE', 'SEMNUMERO', 'NA', 'NI', 'NAOINFORMADO', 'NAOTEM', 'NENHUM', '0', '00', '000'
  ) THEN
    RETURN '';
  END IF;
  RETURN cleaned;
END;
$$;

-- Mescla segura de duplicatas reais existentes (mesmo customer_id + mesmo serial normalizado)
DO $$
DECLARE
  dup_group record;
  dup_row record;
BEGIN
  FOR dup_group IN
    SELECT
      customer_id,
      public.normalize_equip_serial(equip_serial) AS norm_serial,
      (ARRAY_AGG(id ORDER BY created_at ASC, id ASC))[1] AS keep_id
    FROM public.customer_equipments
    WHERE public.normalize_equip_serial(equip_serial) <> ''
    GROUP BY customer_id, public.normalize_equip_serial(equip_serial)
    HAVING COUNT(*) > 1
  LOOP
    FOR dup_row IN
      SELECT id
      FROM public.customer_equipments
      WHERE customer_id = dup_group.customer_id
        AND public.normalize_equip_serial(equip_serial) = dup_group.norm_serial
        AND id <> dup_group.keep_id
    LOOP
      UPDATE public.service_orders
      SET equipment_id = dup_group.keep_id
      WHERE equipment_id = dup_row.id;

      DELETE FROM public.customer_equipments
      WHERE id = dup_row.id;
    END LOOP;
  END LOOP;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_customer_equipments_customer_serial_norm
  ON public.customer_equipments (customer_id, public.normalize_equip_serial(equip_serial))
  WHERE public.normalize_equip_serial(equip_serial) <> '';

COMMIT;
