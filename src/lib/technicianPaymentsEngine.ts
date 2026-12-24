import { toLocalDateKey, formatLocalDateBR } from './financeEngine';
import { TechnicianPayment, TechnicianPaymentItem, TechnicianPaymentMethod } from './types';

export const TECH_PERCENT_DEFAULT = 70;
export const WORKSHOP_PERCENT_DEFAULT = 30;
export const TECH_PAYMENT_EXPENSE_CATEGORY = 'Mão de obra — Técnicos';

export const VALID_TECH_PAYMENT_METHODS: TechnicianPaymentMethod[] = [
  'pix',
  'transferencia',
  'dinheiro',
  'outro',
];

export const TECH_PAYMENT_METHOD_LABELS: Record<TechnicianPaymentMethod, string> = {
  pix: 'PIX',
  transferencia: 'Transferência Bancária',
  dinheiro: 'Dinheiro',
  outro: 'Outro',
};

export interface EligibleServiceOrder {
  id: string;
  order_number: number;
  technician_id: string | null;
  status: string;
  status_financeiro: string | null;
  paid_at: string | null;
  labor_cost: number | null;
  customer_name?: string;
  customers?: { name?: string } | null;
}

export interface TechnicianSplitResult {
  laborTotal: number;
  techPercent: number;
  workshopPercent: number;
  amountDue: number;
  workshopShare: number;
}

export interface ReleaseQueueOrderRow {
  id: string;
  order_number: number;
  customer_name: string;
  paid_at: string;
  paid_date_key: string;
  competence_month: string;
  labor_cost: number;
  estimated_tech_share: number;
}

export interface ReleaseQueueTechnicianGroup {
  technician_id: string;
  technician_name: string;
  orders: ReleaseQueueOrderRow[];
  laborTotal: number;
  amountDue: number;
  workshopShare: number;
}

export interface PaymentDivergenceItem {
  itemId: string;
  serviceOrderId: string;
  orderNumber: number;
  customerName: string;
  laborCostSnapshot: number;
  currentStatusFinanceiro: string;
  currentPaidAt: string | null;
}

export function roundMoney(value: number | null | undefined): number {
  const safe = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  return Math.round((safe + Number.EPSILON) * 100) / 100;
}

export function parsePtBrMoneyInput(raw: string): number | null {
  const cleaned = raw.trim().replace(/R\$\s*/gi, '').replace(/\s+/g, '');
  if (!cleaned) return null;
  const normalized = cleaned.includes(',')
    ? cleaned.replace(/\./g, '').replace(',', '.')
    : cleaned;
  if (!/^-?\d+(\.\d+)?$/.test(normalized)) return null;
  const value = Number(normalized);
  return Number.isFinite(value) ? value : null;
}

/**
 * R2 & R4: Base = somente mão de obra.
 * Padrão 70/30: amount_due = round(total_mao_de_obra × (techPercent/100); 2),
 * arredondado uma única vez sobre o total. Aceita percentual customizado.
 */
export function calculateTechnicianSplit(
  laborTotal: number,
  techPercent = TECH_PERCENT_DEFAULT,
  workshopPercent?: number
): TechnicianSplitResult {
  const safeTotal = roundMoney(Math.max(0, Number(laborTotal) || 0));
  const safeTechPercent = roundMoney(
    Math.min(999.99, Math.max(0, Number.isFinite(techPercent) ? techPercent : TECH_PERCENT_DEFAULT))
  );
  const safeWorkshopPercent =
    workshopPercent !== undefined && Number.isFinite(workshopPercent)
      ? roundMoney(Math.max(0, workshopPercent))
      : roundMoney(Math.max(0, 100 - safeTechPercent));
  const amountDue = roundMoney(safeTotal * (safeTechPercent / 100));
  const workshopShare = roundMoney(Math.max(0, safeTotal - amountDue));
  return {
    laborTotal: safeTotal,
    techPercent: safeTechPercent,
    workshopPercent: safeWorkshopPercent,
    amountDue,
    workshopShare,
  };
}

/**
 * Calcula a divisão quando o administrador edita manualmente o valor em R$ a ser pago ao técnico.
 * Mantém o valor exato informado e deriva o percentual efetivo e a parte da oficina.
 */
export function calculateTechnicianSplitFromCustomAmount(
  laborTotal: number,
  customAmountDue: number
): TechnicianSplitResult {
  const safeTotal = roundMoney(Math.max(0, Number(laborTotal) || 0));
  const safeAmount = roundMoney(Math.max(0, Number(customAmountDue) || 0));
  const techPercent =
    safeTotal > 0
      ? roundMoney(Math.min(999.99, Math.max(0, (safeAmount / safeTotal) * 100)))
      : TECH_PERCENT_DEFAULT;
  const workshopPercent = safeTotal > 0 ? roundMoney(Math.max(0, 100 - techPercent)) : 0;
  const workshopShare = roundMoney(Math.max(0, safeTotal - safeAmount));
  return {
    laborTotal: safeTotal,
    techPercent,
    workshopPercent,
    amountDue: safeAmount,
    workshopShare,
  };
}

/**
 * R10: Competência do pagamento do técnico = mês do paid_at da OS (fuso local PT-BR).
 */
export function getOrderCompetenceMonth(paidAt: string | null | undefined): string {
  const key = toLocalDateKey(paidAt);
  return key.length >= 7 ? key.slice(0, 7) : '';
}

/**
 * R1, R8 & R10: OS elegível = paga pelo cliente (status_financeiro='pago' + paid_at),
 * com técnico definido, labor_cost > 0 e não vinculada a pagamento ativo.
 */
export function isOrderEligibleForTechPayment(
  order: EligibleServiceOrder,
  linkedOrderIds: Set<string>
): boolean {
  if (!order.id || !order.technician_id) return false;
  if (order.status_financeiro !== 'pago') return false;
  if (!order.paid_at) return false;
  if (Number(order.labor_cost || 0) <= 0) return false;
  if (linkedOrderIds.has(order.id)) return false;
  return true;
}

export function getMonthDateRange(monthKey: string): { periodStart: string; periodEnd: string } {
  const match = /^(\d{4})-(\d{2})$/.exec(monthKey.trim());
  if (!match) {
    const now = new Date();
    const y = now.getFullYear();
    const m = now.getMonth() + 1;
    const lastDay = new Date(y, m, 0).getDate();
    return {
      periodStart: `${y}-${String(m).padStart(2, '0')}-01`,
      periodEnd: `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`,
    };
  }
  const y = Number(match[1]);
  const m = Number(match[2]);
  const lastDay = new Date(y, m, 0).getDate();
  return {
    periodStart: `${y}-${String(m).padStart(2, '0')}-01`,
    periodEnd: `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`,
  };
}

export function groupReleaseQueueByTechnician(
  orders: EligibleServiceOrder[],
  technicians: { id: string; full_name: string }[],
  linkedOrderIds: Set<string>,
  monthFilter: string = 'all'
): ReleaseQueueTechnicianGroup[] {
  const techNameMap = new Map<string, string>();
  for (const t of technicians) {
    techNameMap.set(t.id, t.full_name || 'Técnico');
  }

  const grouped = new Map<string, ReleaseQueueOrderRow[]>();

  for (const order of orders) {
    if (!isOrderEligibleForTechPayment(order, linkedOrderIds)) continue;

    const paidKey = toLocalDateKey(order.paid_at);
    const compMonth = paidKey.slice(0, 7);
    if (monthFilter && monthFilter !== 'all' && compMonth !== monthFilter) continue;

    const tid = order.technician_id as string;
    const labor = roundMoney(Number(order.labor_cost || 0));
    const row: ReleaseQueueOrderRow = {
      id: order.id,
      order_number: order.order_number,
      customer_name: order.customer_name || order.customers?.name || 'Cliente não informado',
      paid_at: order.paid_at as string,
      paid_date_key: paidKey,
      competence_month: compMonth,
      labor_cost: labor,
      estimated_tech_share: roundMoney(labor * (TECH_PERCENT_DEFAULT / 100)),
    };

    const list = grouped.get(tid) ?? [];
    list.push(row);
    grouped.set(tid, list);
  }

  const result: ReleaseQueueTechnicianGroup[] = [];
  for (const [tid, orderRows] of grouped.entries()) {
    orderRows.sort((a, b) => a.paid_date_key.localeCompare(b.paid_date_key) || a.order_number - b.order_number);
    const rawLaborSum = orderRows.reduce((sum, r) => sum + r.labor_cost, 0);
    const split = calculateTechnicianSplit(rawLaborSum);
    result.push({
      technician_id: tid,
      technician_name: techNameMap.get(tid) || 'Técnico não identificado',
      orders: orderRows,
      laborTotal: split.laborTotal,
      amountDue: split.amountDue,
      workshopShare: split.workshopShare,
    });
  }

  result.sort((a, b) => b.amountDue - a.amountDue || a.technician_name.localeCompare(b.technician_name));
  return result;
}

/**
 * R3: Lançamento manual avulso exige descrição obrigatória e valor > 0.
 */
export function validateManualItem(description: string, amount: number): string | null {
  if (!description || !description.trim()) {
    return 'Informe uma descrição obrigatória para o lançamento manual.';
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    return 'Informe um valor de mão de obra maior que zero para o lançamento manual.';
  }
  return null;
}

/**
 * R6: Marcar como pago EXIGE comprovante de transferência + data + forma válida.
 */
export function validateMarkAsPaidInput(params: {
  hasReceipt: boolean;
  paidDate: string;
  paymentMethod: string;
}): string | null {
  if (!params.hasReceipt) {
    return 'Anexe o comprovante de transferência (foto ou PDF) antes de marcar como pago.';
  }
  if (!params.paidDate || !/^\d{4}-\d{2}-\d{2}$/.test(params.paidDate.trim())) {
    return 'Informe uma data de pagamento válida.';
  }
  if (!VALID_TECH_PAYMENT_METHODS.includes(params.paymentMethod as TechnicianPaymentMethod)) {
    return 'Selecione uma forma de pagamento válida (PIX, Transferência, Dinheiro ou Outro).';
  }
  return null;
}

/**
 * R10: Para pagamentos já 'pago' ou 'assinado', detecta OS vinculadas que foram
 * estornadas posteriormente na Oficina (status_financeiro !== 'pago' ou paid_at nulo).
 */
export function detectPaymentDivergences(
  payment: Pick<TechnicianPayment, 'status'>,
  items: TechnicianPaymentItem[]
): PaymentDivergenceItem[] {
  if (payment.status !== 'pago' && payment.status !== 'assinado') {
    return [];
  }

  const divergences: PaymentDivergenceItem[] = [];
  for (const item of items) {
    if (!item.service_order_id || !item.service_orders) continue;
    const os = item.service_orders;
    if (os.status_financeiro !== 'pago' || !os.paid_at) {
      divergences.push({
        itemId: item.id,
        serviceOrderId: item.service_order_id,
        orderNumber: os.order_number,
        customerName: os.customers?.name || item.description || 'Cliente',
        laborCostSnapshot: roundMoney(Number(item.labor_cost_snapshot || 0)),
        currentStatusFinanceiro: os.status_financeiro || 'pendente',
        currentPaidAt: os.paid_at ?? null,
      });
    }
  }
  return divergences;
}

/**
 * R9: Payload espelho em `expenses` ao marcar pagamento como pago.
 */
export function buildExpenseMirrorPayload(params: {
  technicianName: string;
  periodStart: string;
  periodEnd: string;
  amountDue: number;
  paidDateKey: string;
  paidAtIso: string;
  transferReceiptUrl: string;
}) {
  const periodLabel = `${formatLocalDateBR(params.periodStart)} a ${formatLocalDateBR(params.periodEnd)}`;
  return {
    description: `Pagamento Técnico — ${params.technicianName} (${periodLabel})`,
    category: TECH_PAYMENT_EXPENSE_CATEGORY,
    amount: roundMoney(params.amountDue),
    due_date: params.paidDateKey,
    paid_at: params.paidAtIso,
    status: 'pago' as const,
    recurrence: 'única' as const,
    attachment_url: params.transferReceiptUrl,
    cost_center_id: null,
  };
}

export function getTechnicianPaymentStatusMeta(status: TechnicianPayment['status']): {
  label: string;
  badgeClass: string;
} {
  switch (status) {
    case 'pendente':
      return { label: 'Pendente', badgeClass: 'bg-amber-100 text-amber-800 border-amber-200' };
    case 'pago':
      return { label: 'Aguardando assinatura', badgeClass: 'bg-blue-100 text-blue-800 border-blue-200' };
    case 'assinado':
      return { label: 'Assinado', badgeClass: 'bg-emerald-100 text-emerald-800 border-emerald-200' };
    case 'cancelado':
      return { label: 'Cancelado', badgeClass: 'bg-slate-100 text-slate-500 border-slate-200' };
  }
}
