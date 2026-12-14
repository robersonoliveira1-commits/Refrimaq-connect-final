-- Add purchase supplier and purchase invoice (NF) fields to stock_movements
ALTER TABLE public.stock_movements
  ADD COLUMN IF NOT EXISTS supplier text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS invoice_number text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS invoice_url text NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_stock_movements_supplier
  ON public.stock_movements(supplier)
  WHERE supplier <> '';

CREATE INDEX IF NOT EXISTS idx_stock_movements_invoice_number
  ON public.stock_movements(invoice_number)
  WHERE invoice_number <> '';
