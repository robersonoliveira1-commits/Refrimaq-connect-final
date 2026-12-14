import { supabase } from '../lib/supabase';
import { compressImageFile } from '../utils/imageCompressor';
import { encodePurchaseMetadataInReason } from '../lib/partsServicesEngine';

export interface PartProduct {
  id: string;
  internal_code: string;
  name: string;
  category: string;
  manufacturer: string;
  unit: string;
  cost_price: number;
  unit_price: number;
  stock_quantity: number;
  stock_min: number;
  location: string;
  part_notes: string;
  photo_url: string;
  description: string;
  created_at: string;
  updated_at: string;
}

export interface ServiceCatalogItem {
  id: string;
  name: string;
  category: string;
  estimated_time: string;
  technician_name: string;
  price: number;
  notes: string;
  active: boolean;
  created_at: string;
}

export interface StockMovementRow {
  id: string;
  product_id: string;
  product_name: string;
  movement_type: string;
  quantity: number;
  quantity_before: number;
  quantity_after: number;
  reason: string;
  responsible: string;
  supplier?: string | null;
  invoice_number?: string | null;
  invoice_url?: string | null;
  created_at: string;
}

export interface StockAuditRow {
  id: string;
  responsible: string;
  notes: string;
  status: string;
  created_at: string;
  closed_at: string | null;
}

export interface AuditItemRow {
  id: string;
  audit_id: string;
  product_id: string;
  product_name: string;
  system_quantity: number;
  counted_quantity: number | null;
  divergence: number | null;
  justification: string;
}

export async function fetchAllPages<T>(
  queryPage: (
    from: number,
    to: number
  ) => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>,
  pageSize = 1000
): Promise<T[]> {
  const all: T[] = [];
  let from = 0;
  for (let guard = 0; guard < 25; guard++) {
    const { data, error } = await queryPage(from, from + pageSize - 1);
    if (error || !data || data.length === 0) break;
    all.push(...(data as T[]));
    if (data.length < pageSize) break;
    from += pageSize;
  }
  return all;
}

export async function fetchActiveProducts(): Promise<PartProduct[]> {
  return fetchAllPages<PartProduct>((from, to) =>
    supabase.from('products').select('*').eq('active', true).order('name').range(from, to)
  );
}

export async function uploadPartPhoto(file: File): Promise<string> {
  const compressedFile = await compressImageFile(file, 1200, 1200, 0.75);
  const ext = compressedFile.name.split('.').pop() || 'jpg';
  const path = `parts_${Date.now()}_${Math.random().toString(36).substring(2, 8)}.${ext}`;

  const primary = await supabase.storage
    .from('used-items-photos')
    .upload(path, compressedFile, { upsert: true, contentType: compressedFile.type || 'image/jpeg' });
  if (!primary.error && primary.data) {
    return supabase.storage.from('used-items-photos').getPublicUrl(primary.data.path).data
      .publicUrl;
  }

  const fallback = await supabase.storage
    .from('product-photos')
    .upload(path, compressedFile, { upsert: true, contentType: compressedFile.type || 'image/jpeg' });
  if (fallback.error || !fallback.data) {
    throw fallback.error || new Error('Falha no upload');
  }
  return supabase.storage.from('product-photos').getPublicUrl(fallback.data.path).data.publicUrl;
}

export async function softDeleteProduct(id: string): Promise<string | null> {
  const { error } = await supabase
    .from('products')
    .update({ active: false, updated_at: new Date().toISOString() })
    .eq('id', id);
  return error ? error.message : null;
}

export async function fetchActiveServices(): Promise<ServiceCatalogItem[]> {
  return fetchAllPages<ServiceCatalogItem>((from, to) =>
    supabase.from('services').select('*').eq('active', true).order('name').range(from, to)
  );
}

export async function saveServiceItem(
  id: string | undefined,
  payload: Record<string, unknown>
): Promise<string | null> {
  const res = id
    ? await supabase.from('services').update(payload).eq('id', id)
    : await supabase.from('services').insert(payload);
  return res.error ? res.error.message : null;
}

export async function softDeleteService(id: string): Promise<string | null> {
  const { error } = await supabase
    .from('services')
    .update({ active: false, updated_at: new Date().toISOString() })
    .eq('id', id);
  return error ? error.message : null;
}

export async function fetchMovementsAndProducts(): Promise<{
  movements: StockMovementRow[];
  products: PartProduct[];
}> {
  const [movements, products] = await Promise.all([
    fetchAllPages<StockMovementRow>((from, to) =>
      supabase
        .from('stock_movements')
        .select('*')
        .order('created_at', { ascending: false })
        .range(from, to)
    ),
    fetchAllPages<PartProduct>((from, to) =>
      supabase
        .from('products')
        .select('id,name,manufacturer,stock_quantity,unit,cost_price')
        .eq('active', true)
        .order('name')
        .range(from, to)
    ),
  ]);
  return { movements, products };
}

const MAX_INVOICE_FILE_BYTES = 15 * 1024 * 1024; // 15 MB

/**
 * Uploads a purchase invoice (PDF or image) to `expenses-attachments` (private bucket),
 * falling back to `company-assets` if unavailable.
 */
export async function uploadPurchaseInvoice(file: File): Promise<string> {
  if (file.size > MAX_INVOICE_FILE_BYTES) {
    throw new Error('O arquivo da NF ultrapassa o limite de 15 MB.');
  }

  const isImage = file.type.startsWith('image/');
  const fileToUpload = isImage ? await compressImageFile(file, 1600, 1600, 0.8) : file;
  const rawExt = (fileToUpload.name.split('.').pop() || (isImage ? 'jpg' : 'pdf'))
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  const ext = rawExt || (isImage ? 'jpg' : 'pdf');
  const fileName = `nf_${Date.now()}_${Math.random().toString(36).substring(2, 8)}.${ext}`;
  const contentType = fileToUpload.type || (ext === 'pdf' ? 'application/pdf' : 'image/jpeg');

  const primary = await supabase.storage
    .from('expenses-attachments')
    .upload(`purchase-invoices/${fileName}`, fileToUpload, { upsert: true, contentType });

  if (!primary.error && primary.data) {
    return supabase.storage.from('expenses-attachments').getPublicUrl(primary.data.path).data
      .publicUrl;
  }

  const fallback = await supabase.storage
    .from('company-assets')
    .upload(`receipts/${fileName}`, fileToUpload, { upsert: true, contentType });

  if (fallback.error || !fallback.data) {
    throw fallback.error || primary.error || new Error('Falha no upload da NF de compra');
  }
  return supabase.storage.from('company-assets').getPublicUrl(fallback.data.path).data.publicUrl;
}

function isMissingColumnError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  const code = (err.code ?? '').toUpperCase();
  const msg = (err.message ?? '').toLowerCase();
  return (
    code === 'PGRST204' ||
    code === '42703' ||
    msg.includes('could not find') ||
    msg.includes('does not exist') ||
    msg.includes('schema cache')
  );
}

/**
 * Schema-safe insert into `stock_movements`:
 * Tries dedicated `supplier`, `invoice_number`, `invoice_url` columns first;
 * if the DB migration has not been applied yet, falls back to encoding the
 * metadata inside `reason` so no data is lost.
 */
export async function insertStockMovement(payload: {
  product_id: string;
  product_name: string;
  movement_type: string;
  quantity: number;
  quantity_before: number;
  quantity_after: number;
  reason: string;
  responsible: string;
  supplier?: string;
  invoice_number?: string;
  invoice_url?: string;
}): Promise<{ error: { message: string } | null }> {
  const supplier = (payload.supplier ?? '').trim();
  const invoiceNumber = (payload.invoice_number ?? '').trim();
  const invoiceUrl = (payload.invoice_url ?? '').trim();
  const hasPurchaseMeta = Boolean(supplier || invoiceNumber || invoiceUrl);

  const baseRecord = {
    product_id: payload.product_id,
    product_name: payload.product_name,
    movement_type: payload.movement_type,
    quantity: payload.quantity,
    quantity_before: payload.quantity_before,
    quantity_after: payload.quantity_after,
    reason: payload.reason,
    responsible: payload.responsible,
  };

  if (!hasPurchaseMeta) {
    const { error } = await supabase.from('stock_movements').insert(baseRecord);
    return { error };
  }

  const { error: richErr } = await supabase.from('stock_movements').insert({
    ...baseRecord,
    supplier,
    invoice_number: invoiceNumber,
    invoice_url: invoiceUrl,
  });

  if (!richErr || !isMissingColumnError(richErr)) {
    return { error: richErr };
  }

  const fallbackReason = encodePurchaseMetadataInReason(payload.reason, {
    supplier,
    invoiceNumber,
    invoiceUrl,
  });

  const { error: fallbackErr } = await supabase.from('stock_movements').insert({
    ...baseRecord,
    reason: fallbackReason,
  });
  return { error: fallbackErr };
}

export async function fetchAuditsAndProducts(): Promise<{
  audits: StockAuditRow[];
  products: PartProduct[];
}> {
  const [audits, products] = await Promise.all([
    fetchAllPages<StockAuditRow>((from, to) =>
      supabase
        .from('stock_audits')
        .select('*')
        .order('created_at', { ascending: false })
        .range(from, to)
    ),
    fetchAllPages<PartProduct>((from, to) =>
      supabase
        .from('products')
        .select('id,internal_code,name,category,stock_quantity,unit,stock_min,location')
        .eq('active', true)
        .order('name')
        .range(from, to)
    ),
  ]);
  return { audits, products };
}

export async function fetchAuditItems(auditId: string): Promise<AuditItemRow[]> {
  return fetchAllPages<AuditItemRow>((from, to) =>
    supabase
      .from('stock_audit_items')
      .select('*')
      .eq('audit_id', auditId)
      .order('product_name')
      .range(from, to)
  );
}

export async function deleteStockAudit(auditId: string): Promise<string | null> {
  const { error } = await supabase.from('stock_audits').delete().eq('id', auditId);
  return error ? error.message : null;
}

export async function fetchInventoryReportData(): Promise<{
  products: PartProduct[];
  movements: StockMovementRow[];
  servicesCount: number;
}> {
  const [products, movements, services] = await Promise.all([
    fetchAllPages<PartProduct>((from, to) =>
      supabase.from('products').select('*').eq('active', true).range(from, to)
    ),
    fetchAllPages<StockMovementRow>((from, to) =>
      supabase
        .from('stock_movements')
        .select('*')
        .order('created_at', { ascending: false })
        .range(from, to)
    ),
    fetchAllPages<{ id: string }>((from, to) =>
      supabase.from('services').select('id').eq('active', true).range(from, to)
    ),
  ]);
  return { products, movements, servicesCount: services.length };
}
