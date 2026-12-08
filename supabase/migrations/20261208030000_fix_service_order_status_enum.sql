-- Fix: incluir 'Em Diagnóstico' e 'Aguardando Peças' na trigger de validação de status de OS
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
