import { useState, useEffect, useMemo, useCallback } from 'react';
import imageCompression from 'browser-image-compression';
import {
  Wallet,
  Plus,
  RefreshCw,
  Loader2,
  X,
  CheckCircle2,
  AlertTriangle,
  FileText,
  Upload,
  Download,
  Trash2,
  ChevronDown,
  ChevronUp,
  Clock,
  Ban,
  Edit3,
  ExternalLink,
  Paperclip,
  Users,
  RotateCcw,
} from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { formatBrl } from '../../lib/formatters';
import { formatLocalDateBR, toLocalDateKey } from '../../lib/financeEngine';
import { UserProfile } from '../../lib/auth';
import { logFinancialAudit } from '../../lib/osStockSync';
import { resolveStorageSignedUrl } from '../../lib/storageSignedUrl';
import { fetchCompanyConfig } from '../../lib/companyConfig';
import {
  EligibleServiceOrder,
  TECH_PAYMENT_METHOD_LABELS,
  TECH_PERCENT_DEFAULT,
  buildExpenseMirrorPayload,
  calculateTechnicianSplit,
  calculateTechnicianSplitFromCustomAmount,
  detectPaymentDivergences,
  getMonthDateRange,
  getOrderCompetenceMonth,
  getTechnicianPaymentStatusMeta,
  groupReleaseQueueByTechnician,
  isOrderEligibleForTechPayment,
  parsePtBrMoneyInput,
  roundMoney,
  validateManualItem,
  validateMarkAsPaidInput,
} from '../../lib/technicianPaymentsEngine';
import {
  TechnicianPayment,
  TechnicianPaymentItem,
  TechnicianPaymentMethod,
  TechnicianPaymentStatus,
} from '../../lib/types';
import {
  generateTechnicianPaymentReceiptPdf,
  triggerBlobDownload,
} from '../../utils/technicianPaymentPdf';

interface TechnicianPaymentsTabProps {
  profile: UserProfile | null;
}

interface TechnicianOption {
  id: string;
  full_name: string;
}

interface ManualDraftItem {
  tempId: string;
  description: string;
  amount: number;
}

const BUCKET = 'technician-payments';

const getTodayLocalKey = () => toLocalDateKey(new Date());

function sanitizeFileName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]/g, '_');
}

async function prepareUploadFile(file: File): Promise<File> {
  if (file.type.startsWith('image/')) {
    try {
      return await imageCompression(file, {
        maxSizeMB: 0.8,
        maxWidthOrHeight: 1600,
        useWebWorker: true,
      });
    } catch {
      return file;
    }
  }
  return file;
}

export default function TechnicianPaymentsTab({ profile }: TechnicianPaymentsTabProps) {
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const [technicians, setTechnicians] = useState<TechnicianOption[]>([]);
  const [paidOrders, setPaidOrders] = useState<EligibleServiceOrder[]>([]);
  const [payments, setPayments] = useState<TechnicianPayment[]>([]);
  const [allItems, setAllItems] = useState<TechnicianPaymentItem[]>([]);

  // Filters
  const [monthFilter, setMonthFilter] = useState<string>(() => getTodayLocalKey().slice(0, 7));
  const [techFilter, setTechFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | TechnicianPaymentStatus>('all');
  const [expandedQueueTechs, setExpandedQueueTechs] = useState<Record<string, boolean>>({});

  // Create / Edit Modal
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [editingPaymentId, setEditingPaymentId] = useState<string | null>(null);
  const [draftTechId, setDraftTechId] = useState<string>('');
  const [draftPeriodStart, setDraftPeriodStart] = useState<string>('');
  const [draftPeriodEnd, setDraftPeriodEnd] = useState<string>('');
  const [draftDueDate, setDraftDueDate] = useState<string>('');
  const [draftNotes, setDraftNotes] = useState<string>('');
  const [includeOtherMonths, setIncludeOtherMonths] = useState<boolean>(false);
  const [selectedOrderIds, setSelectedOrderIds] = useState<Set<string>>(new Set());
  const [manualItems, setManualItems] = useState<ManualDraftItem[]>([]);
  const [manualDesc, setManualDesc] = useState<string>('');
  const [manualAmount, setManualAmount] = useState<string>('');
  const [manualError, setManualError] = useState<string | null>(null);
  const [draftTechPercent, setDraftTechPercent] = useState<number>(TECH_PERCENT_DEFAULT);
  const [draftPercentInput, setDraftPercentInput] = useState<string>(String(TECH_PERCENT_DEFAULT));
  const [draftCustomAmountInput, setDraftCustomAmountInput] = useState<string | null>(null);
  const [savingDraft, setSavingDraft] = useState<boolean>(false);

  // Detail Modal
  const [selectedPaymentId, setSelectedPaymentId] = useState<string | null>(null);
  const [payMethod, setPayMethod] = useState<TechnicianPaymentMethod>('pix');
  const [payDate, setPayDate] = useState<string>(() => getTodayLocalKey());
  const [receiptFile, setReceiptFile] = useState<File | null>(null);
  const [signedReceiptFile, setSignedReceiptFile] = useState<File | null>(null);
  const [actionLoading, setActionLoading] = useState<boolean>(false);

  const operatorName = profile?.full_name || 'Administrador';

  const loadAll = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const [techRes, ordersRes, paymentsRes, itemsRes] = await Promise.all([
        supabase
          .from('user_profiles')
          .select('id, full_name, role, active')
          .eq('role', 'technician')
          .order('full_name'),
        supabase
          .from('service_orders')
          .select('id, order_number, technician_id, status, status_financeiro, paid_at, labor_cost, customers(name)')
          .eq('status_financeiro', 'pago')
          .not('paid_at', 'is', null)
          .not('technician_id', 'is', null),
        supabase
          .from('technician_payments')
          .select('*, technician:user_profiles!technician_payments_technician_id_fkey(id, full_name)')
          .order('created_at', { ascending: false }),
        supabase
          .from('technician_payment_items')
          .select('*, service_orders(id, order_number, status, status_financeiro, paid_at, labor_cost, customers(name))')
          .order('created_at', { ascending: true }),
      ]);

      if (paymentsRes.error) {
        throw new Error(
          `Erro ao carregar pagamentos de técnicos: ${paymentsRes.error.message}. Verifique se a migration foi executada no Supabase.`
        );
      }

      setTechnicians(
        ((techRes.data || []) as Array<{ id: string; full_name: string }>).map(t => ({
          id: t.id,
          full_name: t.full_name,
        }))
      );
      setPaidOrders((ordersRes.data || []) as unknown as EligibleServiceOrder[]);
      setPayments((paymentsRes.data || []) as unknown as TechnicianPayment[]);
      setAllItems((itemsRes.data || []) as unknown as TechnicianPaymentItem[]);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Erro ao carregar dados do módulo.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  // Group items by payment_id
  const itemsByPayment = useMemo(() => {
    const map = new Map<string, TechnicianPaymentItem[]>();
    for (const item of allItems) {
      const list = map.get(item.payment_id) ?? [];
      list.push(item);
      map.set(item.payment_id, list);
    }
    return map;
  }, [allItems]);

  // Set of OS currently linked to any active payment (items are deleted on cancel per R8)
  const linkedOrderIds = useMemo(() => {
    const set = new Set<string>();
    for (const item of allItems) {
      if (item.service_order_id) set.add(item.service_order_id);
    }
    return set;
  }, [allItems]);

  // Release queue grouped by technician
  const releaseQueue = useMemo(() => {
    const groups = groupReleaseQueueByTechnician(paidOrders, technicians, linkedOrderIds, monthFilter);
    if (techFilter !== 'all') {
      return groups.filter(g => g.technician_id === techFilter);
    }
    return groups;
  }, [paidOrders, technicians, linkedOrderIds, monthFilter, techFilter]);

  // Divergences per payment (R10)
  const divergencesByPayment = useMemo(() => {
    const map = new Map<string, ReturnType<typeof detectPaymentDivergences>>();
    for (const p of payments) {
      const pItems = itemsByPayment.get(p.id) ?? [];
      const divs = detectPaymentDivergences(p, pItems);
      if (divs.length > 0) {
        map.set(p.id, divs);
      }
    }
    return map;
  }, [payments, itemsByPayment]);

  // Filtered payments list
  const filteredPayments = useMemo(() => {
    return payments.filter(p => {
      if (techFilter !== 'all' && p.technician_id !== techFilter) return false;
      if (statusFilter !== 'all' && p.status !== statusFilter) return false;
      if (monthFilter && monthFilter !== 'all') {
        const pStartMonth = (p.period_start || '').slice(0, 7);
        const pEndMonth = (p.period_end || '').slice(0, 7);
        const items = itemsByPayment.get(p.id) ?? [];
        const hasItemInMonth = items.some(
          it => it.service_orders?.paid_at && getOrderCompetenceMonth(it.service_orders.paid_at) === monthFilter
        );
        if (pStartMonth !== monthFilter && pEndMonth !== monthFilter && !hasItemInMonth) {
          return false;
        }
      }
      return true;
    });
  }, [payments, techFilter, statusFilter, monthFilter, itemsByPayment]);

  // Summary cards
  const summary = useMemo(() => {
    const queueLabor = releaseQueue.reduce((s, g) => s + g.laborTotal, 0);
    const queueDue = releaseQueue.reduce((s, g) => s + g.amountDue, 0);

    const activePayments = filteredPayments.filter(p => p.status !== 'cancelado');
    const pendingPayments = activePayments.filter(p => p.status === 'pendente');
    const paidOrSigned = activePayments.filter(p => p.status === 'pago' || p.status === 'assinado');
    const awaitingSignature = activePayments.filter(p => p.status === 'pago');

    const paymentsLabor = activePayments.reduce((s, p) => s + Number(p.labor_total || 0), 0);
    const pendingDue = pendingPayments.reduce((s, p) => s + Number(p.amount_due || 0), 0);
    const paidDue = paidOrSigned.reduce((s, p) => s + Number(p.amount_due || 0), 0);
    const awaitingSigDue = awaitingSignature.reduce((s, p) => s + Number(p.amount_due || 0), 0);

    return {
      totalLabor: roundMoney(queueLabor + paymentsLabor),
      toPay70: roundMoney(queueDue + pendingDue),
      queueDue: roundMoney(queueDue),
      pendingDue: roundMoney(pendingDue),
      paid70: roundMoney(paidDue),
      awaitingSignatureCount: awaitingSignature.length,
      awaitingSignatureDue: roundMoney(awaitingSigDue),
    };
  }, [releaseQueue, filteredPayments]);

  // Available orders inside Create/Edit modal for draftTechId
  const modalAvailableOrders = useMemo(() => {
    if (!draftTechId) return [];

    // When editing a pending payment, its own currently linked OS are also available
    const editingLinkedIds = new Set<string>();
    if (editingPaymentId) {
      for (const it of itemsByPayment.get(editingPaymentId) ?? []) {
        if (it.service_order_id) editingLinkedIds.add(it.service_order_id);
      }
    }

    const effectiveBlockedIds = new Set<string>();
    for (const id of linkedOrderIds) {
      if (!editingLinkedIds.has(id)) {
        effectiveBlockedIds.add(id);
      }
    }

    return paidOrders
      .filter(o => o.technician_id === draftTechId && isOrderEligibleForTechPayment(o, effectiveBlockedIds))
      .filter(o => {
        if (includeOtherMonths || !draftPeriodStart || !draftPeriodEnd) return true;
        const paidKey = toLocalDateKey(o.paid_at);
        return paidKey >= draftPeriodStart && paidKey <= draftPeriodEnd;
      })
      .sort((a, b) => toLocalDateKey(a.paid_at).localeCompare(toLocalDateKey(b.paid_at)) || a.order_number - b.order_number);
  }, [
    draftTechId,
    editingPaymentId,
    itemsByPayment,
    linkedOrderIds,
    paidOrders,
    includeOtherMonths,
    draftPeriodStart,
    draftPeriodEnd,
  ]);

  // Live totals inside Create/Edit modal
  const draftTotals = useMemo(() => {
    const osLabor = modalAvailableOrders
      .filter(o => selectedOrderIds.has(o.id))
      .reduce((sum, o) => sum + Number(o.labor_cost || 0), 0);
    const manualLabor = manualItems.reduce((sum, m) => sum + m.amount, 0);
    const totalLabor = roundMoney(osLabor + manualLabor);

    if (draftCustomAmountInput !== null) {
      const parsedAmount = parsePtBrMoneyInput(draftCustomAmountInput);
      return calculateTechnicianSplitFromCustomAmount(
        totalLabor,
        parsedAmount !== null && parsedAmount >= 0 ? parsedAmount : 0
      );
    }

    return calculateTechnicianSplit(totalLabor, draftTechPercent);
  }, [modalAvailableOrders, selectedOrderIds, manualItems, draftCustomAmountInput, draftTechPercent]);

  const isCustomSplitActive =
    draftCustomAmountInput !== null || Math.abs(draftTechPercent - TECH_PERCENT_DEFAULT) > 0.001;

  function resetDraftSplitToDefault() {
    setDraftTechPercent(TECH_PERCENT_DEFAULT);
    setDraftPercentInput(String(TECH_PERCENT_DEFAULT));
    setDraftCustomAmountInput(null);
  }

  function openNewPaymentModal(preselectTechId?: string) {
    const range = getMonthDateRange(monthFilter === 'all' ? getTodayLocalKey().slice(0, 7) : monthFilter);
    const targetTech = preselectTechId || (techFilter !== 'all' ? techFilter : technicians[0]?.id || '');

    setEditingPaymentId(null);
    setDraftTechId(targetTech);
    setDraftPeriodStart(range.periodStart);
    setDraftPeriodEnd(range.periodEnd);
    setDraftDueDate(getTodayLocalKey());
    setDraftNotes('');
    setIncludeOtherMonths(monthFilter === 'all');
    setManualItems([]);
    setManualDesc('');
    setManualAmount('');
    setManualError(null);
    setDraftTechPercent(TECH_PERCENT_DEFAULT);
    setDraftPercentInput(String(TECH_PERCENT_DEFAULT));
    setDraftCustomAmountInput(null);

    // Pre-select eligible orders for targetTech in that range
    const initialSelected = new Set<string>();
    if (targetTech) {
      for (const o of paidOrders) {
        if (o.technician_id !== targetTech) continue;
        if (!isOrderEligibleForTechPayment(o, linkedOrderIds)) continue;
        const paidKey = toLocalDateKey(o.paid_at);
        if (monthFilter === 'all' || (paidKey >= range.periodStart && paidKey <= range.periodEnd)) {
          initialSelected.add(o.id);
        }
      }
    }
    setSelectedOrderIds(initialSelected);
    setShowCreateModal(true);
  }

  function openEditPendingModal(payment: TechnicianPayment) {
    const existingItems = itemsByPayment.get(payment.id) ?? [];
    const existingOrderIds = new Set<string>();
    const existingManuals: ManualDraftItem[] = [];

    for (const it of existingItems) {
      if (it.service_order_id) {
        existingOrderIds.add(it.service_order_id);
      } else {
        existingManuals.push({
          tempId: it.id,
          description: it.description,
          amount: Number(it.labor_cost_snapshot || 0),
        });
      }
    }

    setEditingPaymentId(payment.id);
    setDraftTechId(payment.technician_id);
    setDraftPeriodStart(payment.period_start);
    setDraftPeriodEnd(payment.period_end);
    setDraftDueDate(payment.due_date || getTodayLocalKey());
    setDraftNotes(payment.notes || '');
    setIncludeOtherMonths(true);
    setSelectedOrderIds(existingOrderIds);
    setManualItems(existingManuals);
    setManualDesc('');
    setManualAmount('');
    setManualError(null);
    const savedPct = Number(payment.tech_percent ?? TECH_PERCENT_DEFAULT);
    const savedLabor = Number(payment.labor_total ?? 0);
    const savedDue = Number(payment.amount_due ?? 0);
    const expectedFromPct = calculateTechnicianSplit(savedLabor, savedPct).amountDue;
    setDraftTechPercent(savedPct);
    setDraftPercentInput(String(savedPct));
    setDraftCustomAmountInput(
      Math.abs(savedDue - expectedFromPct) > 0.009
        ? savedDue.toFixed(2).replace('.', ',')
        : null
    );
    setSelectedPaymentId(null);
    setShowCreateModal(true);
  }

  function handleAddManualItem() {
    const parsed = parseFloat(manualAmount.replace(/\./g, '').replace(',', '.'));
    const fallbackParsed = parseFloat(manualAmount.replace(',', '.'));
    const value = Number.isFinite(parsed) && manualAmount.includes(',') ? parsed : fallbackParsed;

    const err = validateManualItem(manualDesc, value);
    if (err) {
      setManualError(err);
      return;
    }

    setManualItems(prev => [
      ...prev,
      {
        tempId: `manual_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        description: manualDesc.trim(),
        amount: roundMoney(value),
      },
    ]);
    setManualDesc('');
    setManualAmount('');
    setManualError(null);
  }

  async function handleSaveDraftPayment() {
    if (!draftTechId) {
      setFeedback({ type: 'error', text: 'Selecione um técnico.' });
      return;
    }
    if (!draftPeriodStart || !draftPeriodEnd) {
      setFeedback({ type: 'error', text: 'Informe o período inicial e final.' });
      return;
    }

    const chosenOrders = modalAvailableOrders.filter(o => selectedOrderIds.has(o.id));
    if (chosenOrders.length === 0 && manualItems.length === 0) {
      setFeedback({
        type: 'error',
        text: 'Selecione ao menos uma OS liberada ou adicione um lançamento manual.',
      });
      return;
    }

    const split = draftTotals;
    if (draftCustomAmountInput !== null) {
      const parsedCustom = parsePtBrMoneyInput(draftCustomAmountInput);
      if (parsedCustom === null || parsedCustom <= 0) {
        setFeedback({
          type: 'error',
          text: 'Informe um valor válido maior que zero para o pagamento ao técnico.',
        });
        return;
      }
    }
    if (split.amountDue <= 0) {
      setFeedback({
        type: 'error',
        text: 'O valor a ser pago ao técnico deve ser maior que zero.',
      });
      return;
    }

    setSavingDraft(true);
    setFeedback(null);
    try {
      let paymentId = editingPaymentId;

      if (editingPaymentId) {
        const { error: updErr } = await supabase
          .from('technician_payments')
          .update({
            period_start: draftPeriodStart,
            period_end: draftPeriodEnd,
            due_date: draftDueDate || null,
            notes: draftNotes.trim() || null,
            labor_total: split.laborTotal,
            tech_percent: split.techPercent,
            workshop_percent: split.workshopPercent,
            amount_due: split.amountDue,
          })
          .eq('id', editingPaymentId)
          .eq('status', 'pendente');

        if (updErr) throw new Error(updErr.message);

        const { error: delItemsErr } = await supabase
          .from('technician_payment_items')
          .delete()
          .eq('payment_id', editingPaymentId);
        if (delItemsErr) throw new Error(delItemsErr.message);
      } else {
        const { data: inserted, error: insErr } = await supabase
          .from('technician_payments')
          .insert({
            technician_id: draftTechId,
            period_start: draftPeriodStart,
            period_end: draftPeriodEnd,
            labor_total: split.laborTotal,
            tech_percent: split.techPercent,
            workshop_percent: split.workshopPercent,
            amount_due: split.amountDue,
            status: 'pendente',
            due_date: draftDueDate || null,
            notes: draftNotes.trim() || null,
            created_by: profile?.id || null,
          })
          .select('id')
          .single();

        if (insErr || !inserted) throw new Error(insErr?.message || 'Erro ao criar pagamento.');
        paymentId = inserted.id;
      }

      const itemsToInsert = [
        ...chosenOrders.map(o => ({
          payment_id: paymentId,
          service_order_id: o.id,
          labor_cost_snapshot: roundMoney(Number(o.labor_cost || 0)),
          description: `OS #${String(o.order_number).padStart(4, '0')} — ${o.customers?.name || 'Cliente'}`,
        })),
        ...manualItems.map(m => ({
          payment_id: paymentId,
          service_order_id: null,
          labor_cost_snapshot: roundMoney(m.amount),
          description: m.description,
        })),
      ];

      const { error: itemsErr } = await supabase
        .from('technician_payment_items')
        .insert(itemsToInsert);

      if (itemsErr) {
        // Rollback header if newly created and unique constraint failed
        if (!editingPaymentId && paymentId) {
          await supabase.from('technician_payments').delete().eq('id', paymentId);
        }
        throw new Error(
          itemsErr.code === '23505'
            ? 'Uma das OS selecionadas já foi vinculada a outro pagamento ativo. Atualize a tela e tente novamente.'
            : itemsErr.message
        );
      }

      await logFinancialAudit({
        actionType: editingPaymentId ? 'update' : 'insert',
        tableName: 'technician_payments',
        recordId: paymentId as string,
        userName: operatorName,
        changes: {
          action: editingPaymentId ? 'edit_pending_technician_payment' : 'create_technician_payment',
          technician_id: draftTechId,
          period_start: draftPeriodStart,
          period_end: draftPeriodEnd,
          labor_total: split.laborTotal,
          tech_percent: split.techPercent,
          workshop_percent: split.workshopPercent,
          amount_due: split.amountDue,
          custom_amount_override: draftCustomAmountInput !== null,
          os_count: chosenOrders.length,
          manual_count: manualItems.length,
        },
      });

      setShowCreateModal(false);
      setFeedback({
        type: 'success',
        text: editingPaymentId
          ? 'Composição do pagamento atualizada com sucesso.'
          : 'Pagamento criado como pendente. Anexe o comprovante no detalhe para marcar como pago.',
      });
      await loadAll();
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Erro ao salvar pagamento.',
      });
    } finally {
      setSavingDraft(false);
    }
  }

  const selectedPayment = useMemo(
    () => payments.find(p => p.id === selectedPaymentId) ?? null,
    [payments, selectedPaymentId]
  );

  const selectedPaymentItems = useMemo(
    () => (selectedPayment ? itemsByPayment.get(selectedPayment.id) ?? [] : []),
    [selectedPayment, itemsByPayment]
  );

  const selectedPaymentDivergences = useMemo(
    () => (selectedPayment ? divergencesByPayment.get(selectedPayment.id) ?? [] : []),
    [selectedPayment, divergencesByPayment]
  );

  function openPaymentDetail(payment: TechnicianPayment) {
    setSelectedPaymentId(payment.id);
    setPayMethod(payment.payment_method || 'pix');
    setPayDate(payment.paid_at ? toLocalDateKey(payment.paid_at) : getTodayLocalKey());
    setReceiptFile(null);
    setSignedReceiptFile(null);
  }

  async function handleOpenPrivateFile(rawUrl: string | null | undefined) {
    if (!rawUrl) return;
    const signed = await resolveStorageSignedUrl(rawUrl, BUCKET);
    if (signed) {
      window.open(signed, '_blank', 'noopener,noreferrer');
    }
  }

  async function handleMarkAsPaid() {
    if (!selectedPayment || selectedPayment.status !== 'pendente') return;

    const validationErr = validateMarkAsPaidInput({
      hasReceipt: Boolean(receiptFile),
      paidDate: payDate,
      paymentMethod: payMethod,
    });
    if (validationErr) {
      setFeedback({ type: 'error', text: validationErr });
      return;
    }

    setActionLoading(true);
    setFeedback(null);
    try {
      const fileToUpload = await prepareUploadFile(receiptFile as File);
      const receiptPath = `receipts/${selectedPayment.id}_${Date.now()}_${sanitizeFileName(fileToUpload.name)}`;

      const { error: upReceiptErr } = await supabase.storage
        .from(BUCKET)
        .upload(receiptPath, fileToUpload, { upsert: true });
      if (upReceiptErr) throw new Error(`Falha ao enviar comprovante: ${upReceiptErr.message}`);
      const receiptStorageRef = supabase.storage.from(BUCKET).getPublicUrl(receiptPath).data.publicUrl;

      const paidAtIso = new Date(`${payDate}T12:00:00`).toISOString();
      const techName =
        selectedPayment.technician?.full_name ||
        technicians.find(t => t.id === selectedPayment.technician_id)?.full_name ||
        'Técnico';

      // R9: Criar espelho em expenses
      const expensePayload = buildExpenseMirrorPayload({
        technicianName: techName,
        periodStart: selectedPayment.period_start,
        periodEnd: selectedPayment.period_end,
        amountDue: Number(selectedPayment.amount_due || 0),
        paidDateKey: payDate,
        paidAtIso,
        transferReceiptUrl: receiptStorageRef,
      });

      const { data: expRow, error: expErr } = await supabase
        .from('expenses')
        .insert(expensePayload)
        .select('id')
        .single();
      if (expErr || !expRow) {
        throw new Error(`Falha ao criar despesa espelho em Contas a Pagar: ${expErr?.message || 'erro desconhecido'}`);
      }

      // Gerar Recibo PDF e salvar em recibos/
      const company = await fetchCompanyConfig();
      const updatedForPdf: TechnicianPayment = {
        ...selectedPayment,
        status: 'pago',
        paid_at: paidAtIso,
        payment_method: payMethod,
        transfer_receipt_url: receiptStorageRef,
        expense_id: expRow.id,
      };
      const { blob: pdfBlob, filename } = await generateTechnicianPaymentReceiptPdf({
        payment: updatedForPdf,
        technicianName: techName,
        items: selectedPaymentItems,
        company,
      });

      const pdfPath = `recibos/${selectedPayment.id}_${Date.now()}.pdf`;
      const { error: upPdfErr } = await supabase.storage
        .from(BUCKET)
        .upload(pdfPath, pdfBlob, { contentType: 'application/pdf', upsert: true });
      if (upPdfErr) {
        console.warn('Aviso ao salvar PDF no Storage:', upPdfErr.message);
      }
      const pdfStorageRef = upPdfErr
        ? null
        : supabase.storage.from(BUCKET).getPublicUrl(pdfPath).data.publicUrl;

      const { error: updPayErr } = await supabase
        .from('technician_payments')
        .update({
          status: 'pago',
          paid_at: paidAtIso,
          payment_method: payMethod,
          transfer_receipt_url: receiptStorageRef,
          receipt_pdf_url: pdfStorageRef,
          expense_id: expRow.id,
        })
        .eq('id', selectedPayment.id)
        .eq('status', 'pendente');

      if (updPayErr) throw new Error(updPayErr.message);

      await logFinancialAudit({
        actionType: 'update',
        tableName: 'technician_payments',
        recordId: selectedPayment.id,
        userName: operatorName,
        changes: {
          action: 'mark_technician_payment_paid',
          status: 'pago',
          paid_at: paidAtIso,
          payment_method: payMethod,
          amount_due: selectedPayment.amount_due,
          expense_id: expRow.id,
          transfer_receipt_url: receiptStorageRef,
          receipt_pdf_url: pdfStorageRef,
        },
      });

      // Baixa automaticamente o Recibo PDF para o Admin enviar ao técnico
      triggerBlobDownload(pdfBlob, filename);

      setReceiptFile(null);
      setFeedback({
        type: 'success',
        text: 'Pagamento registrado, despesa lançada em Contas a Pagar e Recibo PDF gerado para envio ao técnico!',
      });
      await loadAll();
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Erro ao marcar pagamento como pago.',
      });
    } finally {
      setActionLoading(false);
    }
  }

  async function handleAttachSignedReceipt() {
    if (!selectedPayment || selectedPayment.status !== 'pago') return;
    if (!signedReceiptFile) {
      setFeedback({ type: 'error', text: 'Selecione a foto ou PDF do recibo assinado pelo técnico.' });
      return;
    }

    setActionLoading(true);
    setFeedback(null);
    try {
      const prepared = await prepareUploadFile(signedReceiptFile);
      const sigPath = `signatures/${selectedPayment.id}_${Date.now()}_${sanitizeFileName(prepared.name)}`;

      const { error: upErr } = await supabase.storage
        .from(BUCKET)
        .upload(sigPath, prepared, { upsert: true });
      if (upErr) throw new Error(`Falha ao enviar recibo assinado: ${upErr.message}`);
      const sigStorageRef = supabase.storage.from(BUCKET).getPublicUrl(sigPath).data.publicUrl;

      const signedAtIso = new Date().toISOString();
      const { error: updErr } = await supabase
        .from('technician_payments')
        .update({
          signature_url: sigStorageRef,
          signed_at: signedAtIso,
          status: 'assinado',
        })
        .eq('id', selectedPayment.id)
        .eq('status', 'pago');

      if (updErr) throw new Error(updErr.message);

      await logFinancialAudit({
        actionType: 'update',
        tableName: 'technician_payments',
        recordId: selectedPayment.id,
        userName: operatorName,
        changes: {
          action: 'attach_signed_receipt',
          status: 'assinado',
          signature_url: sigStorageRef,
          signed_at: signedAtIso,
        },
      });

      setSignedReceiptFile(null);
      setFeedback({
        type: 'success',
        text: 'Recibo assinado anexado! Status atualizado para Assinado.',
      });
      await loadAll();
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Erro ao anexar recibo assinado.',
      });
    } finally {
      setActionLoading(false);
    }
  }

  async function handleDownloadOrGeneratePdf(payment: TechnicianPayment) {
    setActionLoading(true);
    try {
      if (payment.receipt_pdf_url) {
        await handleOpenPrivateFile(payment.receipt_pdf_url);
        return;
      }
      const company = await fetchCompanyConfig();
      const techName =
        payment.technician?.full_name ||
        technicians.find(t => t.id === payment.technician_id)?.full_name ||
        'Técnico';
      const { blob, filename } = await generateTechnicianPaymentReceiptPdf({
        payment,
        technicianName: techName,
        items: itemsByPayment.get(payment.id) ?? [],
        company,
      });
      triggerBlobDownload(blob, filename);
    } finally {
      setActionLoading(false);
    }
  }

  async function handleCancelPayment() {
    if (!selectedPayment || selectedPayment.status !== 'pendente') return;
    if (!confirm('Cancelar este pagamento pendente? Todas as OS vinculadas serão liberadas de volta para a fila.')) {
      return;
    }

    setActionLoading(true);
    setFeedback(null);
    try {
      const removedItemsCount = selectedPaymentItems.length;

      // R8: Remover os itens para liberar as OS no índice único parcial
      const { error: delItemsErr } = await supabase
        .from('technician_payment_items')
        .delete()
        .eq('payment_id', selectedPayment.id);
      if (delItemsErr) throw new Error(delItemsErr.message);

      const { error: updErr } = await supabase
        .from('technician_payments')
        .update({ status: 'cancelado' })
        .eq('id', selectedPayment.id)
        .eq('status', 'pendente');
      if (updErr) throw new Error(updErr.message);

      await logFinancialAudit({
        actionType: 'update',
        tableName: 'technician_payments',
        recordId: selectedPayment.id,
        userName: operatorName,
        changes: {
          action: 'cancel_technician_payment',
          previous_status: 'pendente',
          new_status: 'cancelado',
          released_items_count: removedItemsCount,
        },
      });

      setSelectedPaymentId(null);
      setFeedback({
        type: 'success',
        text: 'Pagamento cancelado e OS liberadas novamente na Fila de Liberação.',
      });
      await loadAll();
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Erro ao cancelar pagamento.',
      });
    } finally {
      setActionLoading(false);
    }
  }

  return (
    <div className="p-6 space-y-6">
      {/* Header + Filters */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-bold text-slate-800 flex items-center gap-2">
            <Wallet className="text-amber-500" size={20} />
            Pagamentos de Técnicos (70% Mão de Obra)
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Exclusivo do Administrador • OS liberadas automaticamente quando pagas pelo cliente
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5 bg-white border border-slate-200 rounded-xl px-2.5 py-1.5 text-sm">
            <button
              type="button"
              onClick={() => setMonthFilter(monthFilter === 'all' ? getTodayLocalKey().slice(0, 7) : 'all')}
              className={`px-2 py-0.5 rounded-lg text-xs font-semibold transition-colors ${
                monthFilter === 'all'
                  ? 'bg-amber-100 text-amber-800'
                  : 'text-slate-500 hover:bg-slate-100'
              }`}
            >
              Todos os meses
            </button>
            {monthFilter !== 'all' && (
              <input
                type="month"
                value={monthFilter}
                onChange={e => setMonthFilter(e.target.value || 'all')}
                className="text-sm text-slate-700 outline-none bg-transparent"
              />
            )}
          </div>

          <select
            value={techFilter}
            onChange={e => setTechFilter(e.target.value)}
            className="bg-white border border-slate-200 rounded-xl px-3 py-2 text-sm text-slate-700 outline-none"
          >
            <option value="all">Todos os técnicos</option>
            {technicians.map(t => (
              <option key={t.id} value={t.id}>
                {t.full_name}
              </option>
            ))}
          </select>

          <select
            value={statusFilter}
            onChange={e => setStatusFilter(e.target.value as 'all' | TechnicianPaymentStatus)}
            className="bg-white border border-slate-200 rounded-xl px-3 py-2 text-sm text-slate-700 outline-none"
          >
            <option value="all">Todos os status</option>
            <option value="pendente">Pendente</option>
            <option value="pago">Aguardando assinatura</option>
            <option value="assinado">Assinado</option>
            <option value="cancelado">Cancelado</option>
          </select>

          <button
            type="button"
            onClick={loadAll}
            className="p-2 bg-white border border-slate-200 rounded-xl text-slate-600 hover:bg-slate-50"
            title="Atualizar"
          >
            <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
          </button>

          <button
            type="button"
            onClick={() => openNewPaymentModal()}
            className="flex items-center gap-1.5 bg-amber-500 hover:bg-amber-600 text-white font-semibold px-4 py-2 rounded-xl text-sm shadow-sm transition-colors"
          >
            <Plus size={16} />
            Novo pagamento
          </button>
        </div>
      </div>

      {/* Feedback Banner */}
      {feedback && (
        <div
          className={`flex items-center justify-between gap-3 px-4 py-3 rounded-xl border text-sm ${
            feedback.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-red-50 border-red-200 text-red-800'
          }`}
        >
          <span>{feedback.text}</span>
          <button type="button" onClick={() => setFeedback(null)} className="opacity-70 hover:opacity-100">
            <X size={16} />
          </button>
        </div>
      )}

      {errorMsg && (
        <div className="bg-red-50 border border-red-200 text-red-700 rounded-xl p-4 text-sm flex items-start gap-2">
          <AlertTriangle size={18} className="shrink-0 mt-0.5" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* 4 Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white rounded-xl p-5 border border-slate-200">
          <div className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1.5">
            Mão de Obra Total (100%)
          </div>
          <div className="text-2xl font-black text-slate-800">{formatBrl(summary.totalLabor)}</div>
          <div className="text-xs text-slate-400 mt-1">Fila liberada + pagamentos ativos</div>
        </div>

        <div className="bg-white rounded-xl p-5 border border-slate-200">
          <div className="text-xs font-semibold text-amber-600 uppercase tracking-wide mb-1.5">
            A Pagar (70%)
          </div>
          <div className="text-2xl font-black text-amber-600">{formatBrl(summary.toPay70)}</div>
          <div className="text-xs text-slate-400 mt-1">
            Fila: {formatBrl(summary.queueDue)} • Pendentes: {formatBrl(summary.pendingDue)}
          </div>
        </div>

        <div className="bg-white rounded-xl p-5 border border-slate-200">
          <div className="text-xs font-semibold text-emerald-600 uppercase tracking-wide mb-1.5">
            Pago (70%)
          </div>
          <div className="text-2xl font-black text-emerald-600">{formatBrl(summary.paid70)}</div>
          <div className="text-xs text-slate-400 mt-1">Pagos e assinados no filtro</div>
        </div>

        <div className="bg-white rounded-xl p-5 border border-slate-200">
          <div className="text-xs font-semibold text-blue-600 uppercase tracking-wide mb-1.5 flex items-center gap-1.5">
            <Clock size={14} /> Aguardando Assinatura
          </div>
          <div className="text-2xl font-black text-blue-600">
            {summary.awaitingSignatureCount}
            <span className="text-sm font-semibold text-slate-400 ml-2">
              ({formatBrl(summary.awaitingSignatureDue)})
            </span>
          </div>
          <div className="text-xs text-slate-400 mt-1">Recibo PDF enviado, falta foto assinada</div>
        </div>
      </div>

      {loading ? (
        <div className="flex justify-center py-12">
          <Loader2 className="animate-spin text-amber-500" size={28} />
        </div>
      ) : (
        <>
          {/* FILA DE LIBERAÇÃO */}
          <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between bg-slate-50">
              <div>
                <h3 className="font-bold text-slate-800 flex items-center gap-2">
                  <Users size={18} className="text-emerald-600" />
                  Fila de Liberação (OS pagas pelos clientes e ainda não pagas ao técnico)
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Somente mão de obra (OS com labor_cost &gt; 0 e status financeiro pago) • Competência pelo mês do pagamento da OS
                </p>
              </div>
              <span className="text-xs font-semibold bg-emerald-100 text-emerald-800 px-2.5 py-1 rounded-full">
                {releaseQueue.reduce((s, g) => s + g.orders.length, 0)} OS liberada(s)
              </span>
            </div>

            {releaseQueue.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-400">
                Nenhuma OS liberada aguardando pagamento para o filtro selecionado.
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {releaseQueue.map(group => {
                  const isOpen = expandedQueueTechs[group.technician_id] ?? true;
                  return (
                    <div key={group.technician_id} className="p-4">
                      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedQueueTechs(prev => ({
                              ...prev,
                              [group.technician_id]: !isOpen,
                            }))
                          }
                          className="flex items-center gap-2 text-left"
                        >
                          {isOpen ? (
                            <ChevronUp size={16} className="text-slate-400" />
                          ) : (
                            <ChevronDown size={16} className="text-slate-400" />
                          )}
                          <span className="font-bold text-slate-800">{group.technician_name}</span>
                          <span className="text-xs bg-slate-100 text-slate-600 px-2 py-0.5 rounded-full">
                            {group.orders.length} OS
                          </span>
                        </button>

                        <div className="flex flex-wrap items-center gap-4 text-sm">
                          <div className="text-slate-500">
                            MO: <strong className="text-slate-800">{formatBrl(group.laborTotal)}</strong>
                          </div>
                          <div className="text-emerald-700">
                            Liberado (70%): <strong>{formatBrl(group.amountDue)}</strong>
                          </div>
                          <button
                            type="button"
                            onClick={() => openNewPaymentModal(group.technician_id)}
                            className="flex items-center gap-1.5 bg-amber-500 hover:bg-amber-600 text-white font-semibold px-3 py-1.5 rounded-lg text-xs transition-colors"
                          >
                            <Plus size={14} />
                            Montar pagamento
                          </button>
                        </div>
                      </div>

                      {isOpen && (
                        <div className="mt-3 overflow-x-auto border border-slate-100 rounded-lg">
                          <table className="w-full text-left text-xs whitespace-nowrap">
                            <thead className="bg-slate-50 text-slate-500 border-b border-slate-100">
                              <tr>
                                <th className="px-3 py-2">Nº OS</th>
                                <th className="px-3 py-2">Cliente</th>
                                <th className="px-3 py-2">Data Pgto OS</th>
                                <th className="px-3 py-2 text-right">Mão de Obra</th>
                                <th className="px-3 py-2 text-right">70% Devido</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100">
                              {group.orders.map(o => (
                                <tr key={o.id} className="hover:bg-slate-50/70">
                                  <td className="px-3 py-2 font-semibold text-slate-700">
                                    OS #{String(o.order_number).padStart(4, '0')}
                                  </td>
                                  <td className="px-3 py-2 text-slate-700">{o.customer_name}</td>
                                  <td className="px-3 py-2 text-slate-500">{formatLocalDateBR(o.paid_at)}</td>
                                  <td className="px-3 py-2 text-right font-medium text-slate-700">
                                    {formatBrl(o.labor_cost)}
                                  </td>
                                  <td className="px-3 py-2 text-right font-semibold text-emerald-700">
                                    {formatBrl(o.estimated_tech_share)}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* LISTA DE PAGAMENTOS */}
          <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between bg-slate-50">
              <h3 className="font-bold text-slate-800 flex items-center gap-2">
                <FileText size={18} className="text-amber-500" />
                Pagamentos Registrados ({filteredPayments.length})
              </h3>
            </div>

            {filteredPayments.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-400">
                Nenhum pagamento encontrado para os filtros selecionados.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm whitespace-nowrap">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 text-xs uppercase">
                    <tr>
                      <th className="px-4 py-3">Técnico</th>
                      <th className="px-4 py-3">Período</th>
                      <th className="px-4 py-3 text-center">Itens</th>
                      <th className="px-4 py-3 text-right">Mão de Obra</th>
                      <th className="px-4 py-3 text-right">Devido ao Técnico</th>
                      <th className="px-4 py-3">Vencimento / Pgto</th>
                      <th className="px-4 py-3">Status</th>
                      <th className="px-4 py-3 text-right">Ações</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filteredPayments.map(p => {
                      const stMeta = getTechnicianPaymentStatusMeta(p.status);
                      const pItems = itemsByPayment.get(p.id) ?? [];
                      const divs = divergencesByPayment.get(p.id) ?? [];
                      const techName =
                        p.technician?.full_name ||
                        technicians.find(t => t.id === p.technician_id)?.full_name ||
                        'Técnico';

                      return (
                        <tr
                          key={p.id}
                          onClick={() => openPaymentDetail(p)}
                          className="hover:bg-amber-50/40 cursor-pointer transition-colors"
                        >
                          <td className="px-4 py-3 font-semibold text-slate-800">
                            <div className="flex items-center gap-2">
                              <span>{techName}</span>
                              {divs.length > 0 && (
                                <span
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-red-100 text-red-700 border border-red-200"
                                  title="Uma ou mais OS vinculadas foram estornadas após o pagamento"
                                >
                                  <AlertTriangle size={11} />
                                  Divergência ({divs.length})
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="px-4 py-3 text-slate-600 text-xs">
                            {formatLocalDateBR(p.period_start)} a {formatLocalDateBR(p.period_end)}
                          </td>
                          <td className="px-4 py-3 text-center text-slate-600">{pItems.length}</td>
                          <td className="px-4 py-3 text-right text-slate-700">
                            {formatBrl(Number(p.labor_total || 0))}
                          </td>
                          <td className="px-4 py-3 text-right font-bold text-slate-900">
                            <div>{formatBrl(Number(p.amount_due || 0))}</div>
                            {Math.abs(Number(p.tech_percent ?? TECH_PERCENT_DEFAULT) - TECH_PERCENT_DEFAULT) > 0.01 && (
                              <div className="text-[10px] font-semibold text-amber-600">
                                ({Number(p.tech_percent)}%)
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-3 text-xs text-slate-500">
                            {p.paid_at
                              ? `Pago em ${formatLocalDateBR(p.paid_at)}`
                              : p.due_date
                                ? `Vence ${formatLocalDateBR(p.due_date)}`
                                : '—'}
                          </td>
                          <td className="px-4 py-3">
                            <span
                              className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold border ${stMeta.badgeClass}`}
                            >
                              {stMeta.label}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-right">
                            <button
                              type="button"
                              onClick={e => {
                                e.stopPropagation();
                                openPaymentDetail(p);
                              }}
                              className="text-xs font-semibold text-amber-600 hover:text-amber-700"
                            >
                              Abrir detalhe
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}

      {/* MODAL NOVO PAGAMENTO / EDITAR PENDENTE */}
      {showCreateModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-3xl max-h-[90vh] flex flex-col overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-bold text-slate-800 text-base">
                {editingPaymentId ? 'Editar Composição do Pagamento Pendente' : 'Novo Pagamento de Técnico'}
              </h3>
              <button
                type="button"
                onClick={() => setShowCreateModal(false)}
                className="text-slate-400 hover:text-slate-600"
              >
                <X size={20} />
              </button>
            </div>

            <div className="p-6 overflow-y-auto space-y-5 flex-1">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">Técnico *</label>
                  <select
                    value={draftTechId}
                    disabled={Boolean(editingPaymentId)}
                    onChange={e => {
                      const newTid = e.target.value;
                      setDraftTechId(newTid);
                      const nextSel = new Set<string>();
                      for (const o of paidOrders) {
                        if (o.technician_id !== newTid) continue;
                        if (!isOrderEligibleForTechPayment(o, linkedOrderIds)) continue;
                        const paidKey = toLocalDateKey(o.paid_at);
                        if (includeOtherMonths || (paidKey >= draftPeriodStart && paidKey <= draftPeriodEnd)) {
                          nextSel.add(o.id);
                        }
                      }
                      setSelectedOrderIds(nextSel);
                    }}
                    className="w-full border border-slate-200 rounded-xl px-3 py-2 text-sm disabled:bg-slate-100"
                  >
                    <option value="">Selecione o técnico...</option>
                    {technicians.map(t => (
                      <option key={t.id} value={t.id}>
                        {t.full_name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">Vencimento</label>
                  <input
                    type="date"
                    value={draftDueDate}
                    onChange={e => setDraftDueDate(e.target.value)}
                    className="w-full border border-slate-200 rounded-xl px-3 py-2 text-sm"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">Período início *</label>
                  <input
                    type="date"
                    value={draftPeriodStart}
                    onChange={e => setDraftPeriodStart(e.target.value)}
                    className="w-full border border-slate-200 rounded-xl px-3 py-2 text-sm"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">Período fim *</label>
                  <input
                    type="date"
                    value={draftPeriodEnd}
                    onChange={e => setDraftPeriodEnd(e.target.value)}
                    className="w-full border border-slate-200 rounded-xl px-3 py-2 text-sm"
                  />
                </div>
              </div>

              {/* OS Liberadas */}
              <div className="border border-slate-200 rounded-xl overflow-hidden">
                <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-bold text-slate-700 uppercase">
                    OS Liberadas e Livres ({modalAvailableOrders.length})
                  </span>
                  <label className="flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={includeOtherMonths}
                      onChange={e => setIncludeOtherMonths(e.target.checked)}
                      className="rounded border-slate-300 text-amber-500"
                    />
                    Mostrar também OS liberadas de outros meses
                  </label>
                </div>

                {modalAvailableOrders.length === 0 ? (
                  <div className="p-4 text-center text-xs text-slate-400">
                    Nenhuma OS liberada encontrada para este técnico no período selecionado. Você ainda pode adicionar um lançamento manual abaixo.
                  </div>
                ) : (
                  <div className="max-h-56 overflow-y-auto divide-y divide-slate-100">
                    {modalAvailableOrders.map(o => {
                      const checked = selectedOrderIds.has(o.id);
                      return (
                        <label
                          key={o.id}
                          className="flex items-center justify-between gap-3 px-4 py-2.5 hover:bg-slate-50 cursor-pointer text-sm"
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => {
                                setSelectedOrderIds(prev => {
                                  const next = new Set(prev);
                                  if (next.has(o.id)) next.delete(o.id);
                                  else next.add(o.id);
                                  return next;
                                });
                              }}
                              className="rounded border-slate-300 text-amber-500"
                            />
                            <div className="truncate">
                              <span className="font-semibold text-slate-800">
                                OS #{String(o.order_number).padStart(4, '0')}
                              </span>
                              <span className="text-slate-500 ml-2">
                                {o.customers?.name || 'Cliente'}
                              </span>
                            </div>
                          </div>
                          <div className="flex items-center gap-4 shrink-0 text-xs">
                            <span className="text-slate-400">Pgto: {formatLocalDateBR(o.paid_at)}</span>
                            <span className="font-bold text-slate-800">
                              {formatBrl(Number(o.labor_cost || 0))}
                            </span>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Lançamento Manual Avulso */}
              <div className="border border-slate-200 rounded-xl p-4 space-y-3">
                <div className="text-xs font-bold text-slate-700 uppercase">
                  Lançamento Manual Avulso (opcional)
                </div>
                <div className="grid grid-cols-1 md:grid-cols-12 gap-2">
                  <input
                    type="text"
                    placeholder="Descrição obrigatória (ex.: Diária extra / Ajuste MO)"
                    value={manualDesc}
                    onChange={e => setManualDesc(e.target.value)}
                    className="md:col-span-7 border border-slate-200 rounded-xl px-3 py-2 text-sm"
                  />
                  <input
                    type="text"
                    placeholder="Valor MO (R$)"
                    value={manualAmount}
                    onChange={e => setManualAmount(e.target.value)}
                    className="md:col-span-3 border border-slate-200 rounded-xl px-3 py-2 text-sm"
                  />
                  <button
                    type="button"
                    onClick={handleAddManualItem}
                    className="md:col-span-2 bg-slate-800 hover:bg-slate-900 text-white font-semibold rounded-xl px-3 py-2 text-xs transition-colors"
                  >
                    + Adicionar
                  </button>
                </div>
                {manualError && <p className="text-xs text-red-600">{manualError}</p>}

                {manualItems.length > 0 && (
                  <div className="divide-y divide-slate-100 border border-slate-100 rounded-lg">
                    {manualItems.map(m => (
                      <div key={m.tempId} className="flex items-center justify-between px-3 py-2 text-sm">
                        <span className="text-slate-700">{m.description}</span>
                        <div className="flex items-center gap-3">
                          <span className="font-semibold text-slate-800">{formatBrl(m.amount)}</span>
                          <button
                            type="button"
                            onClick={() =>
                              setManualItems(prev => prev.filter(item => item.tempId !== m.tempId))
                            }
                            className="text-red-500 hover:text-red-700"
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">Observações</label>
                <textarea
                  rows={2}
                  value={draftNotes}
                  onChange={e => setDraftNotes(e.target.value)}
                  placeholder="Observações internas sobre este fechamento..."
                  className="w-full border border-slate-200 rounded-xl px-3 py-2 text-sm"
                />
              </div>

              {/* Live Totals (70% padrão, editável por % ou valor R$) */}
              <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-start">
                  <div>
                    <div className="text-xs text-slate-500">Total Mão de Obra (100%)</div>
                    <div className="text-lg font-black text-slate-800 mt-1">
                      {formatBrl(draftTotals.laborTotal)}
                    </div>
                  </div>

                  <div>
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <span className="text-xs text-emerald-700 font-semibold flex items-center gap-1">
                        Técnico
                        <input
                          type="text"
                          inputMode="decimal"
                          aria-label="Percentual do técnico"
                          value={draftPercentInput}
                          onChange={e => {
                            const raw = e.target.value;
                            setDraftPercentInput(raw);
                            setDraftCustomAmountInput(null);
                            const parsed = parsePtBrMoneyInput(raw);
                            if (parsed !== null && parsed >= 0 && parsed <= 999.99) {
                              setDraftTechPercent(parsed);
                            }
                          }}
                          className="w-14 text-center text-xs font-bold text-emerald-800 bg-white border border-emerald-300 rounded-md px-1 py-0.5 outline-none focus:ring-2 focus:ring-emerald-400"
                        />
                        <span>%</span>
                      </span>
                      {isCustomSplitActive && (
                        <button
                          type="button"
                          onClick={resetDraftSplitToDefault}
                          className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-700 hover:text-amber-800 bg-amber-100 hover:bg-amber-200/80 px-1.5 py-0.5 rounded-md transition-colors"
                          title="Voltar para o padrão de 70%"
                        >
                          <RotateCcw size={10} /> 70%
                        </button>
                      )}
                    </div>
                    <div className="flex items-center bg-white border border-emerald-300 rounded-lg px-2.5 py-1 focus-within:ring-2 focus-within:ring-emerald-400">
                      <span className="text-sm font-bold text-emerald-700 mr-1.5">R$</span>
                      <input
                        type="text"
                        inputMode="decimal"
                        aria-label="Valor a ser pago ao técnico"
                        value={
                          draftCustomAmountInput !== null
                            ? draftCustomAmountInput
                            : draftTotals.amountDue.toFixed(2).replace('.', ',')
                        }
                        onChange={e => {
                          const raw = e.target.value;
                          setDraftCustomAmountInput(raw);
                          const parsed = parsePtBrMoneyInput(raw);
                          if (parsed !== null && parsed >= 0 && draftTotals.laborTotal > 0) {
                            const derived = calculateTechnicianSplitFromCustomAmount(
                              draftTotals.laborTotal,
                              parsed
                            );
                            setDraftTechPercent(derived.techPercent);
                            setDraftPercentInput(String(derived.techPercent));
                          }
                        }}
                        className="w-full text-base font-black text-emerald-600 bg-transparent outline-none"
                      />
                    </div>
                  </div>

                  <div>
                    <div className="text-xs text-slate-500">
                      Oficina ({draftTotals.workshopPercent}% — registro)
                    </div>
                    <div className="text-lg font-bold text-slate-600 mt-1">
                      {formatBrl(draftTotals.workshopShare)}
                    </div>
                  </div>
                </div>
                {isCustomSplitActive && (
                  <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
                    Valor personalizado em relação ao padrão de 70% ({formatBrl(calculateTechnicianSplit(draftTotals.laborTotal).amountDue)}). Clique em <strong>70%</strong> para restaurar o cálculo padrão.
                  </p>
                )}
              </div>
            </div>

            <div className="px-6 py-4 border-t border-slate-200 bg-slate-50 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowCreateModal(false)}
                className="px-4 py-2 rounded-xl border border-slate-200 bg-white text-slate-600 text-sm font-medium hover:bg-slate-100"
              >
                Fechar
              </button>
              <button
                type="button"
                disabled={savingDraft}
                onClick={handleSaveDraftPayment}
                className="flex items-center gap-2 px-5 py-2 rounded-xl bg-amber-500 hover:bg-amber-600 text-white text-sm font-semibold disabled:opacity-50"
              >
                {savingDraft && <Loader2 size={15} className="animate-spin" />}
                {editingPaymentId ? 'Salvar alterações' : 'Salvar como pendente'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL DETALHE DO PAGAMENTO */}
      {selectedPayment && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-3xl max-h-[90vh] flex flex-col overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h3 className="font-bold text-slate-800 text-base flex items-center gap-2">
                  Pagamento —{' '}
                  {selectedPayment.technician?.full_name ||
                    technicians.find(t => t.id === selectedPayment.technician_id)?.full_name ||
                    'Técnico'}
                  <span
                    className={`px-2.5 py-0.5 rounded-full text-xs font-semibold border ${
                      getTechnicianPaymentStatusMeta(selectedPayment.status).badgeClass
                    }`}
                  >
                    {getTechnicianPaymentStatusMeta(selectedPayment.status).label}
                  </span>
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Período: {formatLocalDateBR(selectedPayment.period_start)} a{' '}
                  {formatLocalDateBR(selectedPayment.period_end)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedPaymentId(null)}
                className="text-slate-400 hover:text-slate-600"
              >
                <X size={20} />
              </button>
            </div>

            <div className="p-6 overflow-y-auto space-y-5 flex-1">
              {/* R10: Alerta de Divergência */}
              {selectedPaymentDivergences.length > 0 && (
                <div className="bg-red-50 border border-red-200 rounded-xl p-4 text-sm text-red-800 space-y-1">
                  <div className="font-bold flex items-center gap-1.5">
                    <AlertTriangle size={16} />
                    ALERTA DE DIVERGÊNCIA — OS estornada após o pagamento ao técnico
                  </div>
                  <p className="text-xs text-red-700">
                    Como este pagamento já foi quitado, nenhum valor foi alterado automaticamente. Verifique os itens abaixo para acerto/desconto em próximo fechamento:
                  </p>
                  <ul className="list-disc list-inside text-xs font-medium pt-1">
                    {selectedPaymentDivergences.map(d => (
                      <li key={d.itemId}>
                        OS #{String(d.orderNumber).padStart(4, '0')} ({d.customerName}) — MO{' '}
                        {formatBrl(d.laborCostSnapshot)} • Status financeiro atual: {d.currentStatusFinanceiro}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Totals strip */}
              <div className="grid grid-cols-3 gap-3 bg-slate-50 border border-slate-200 rounded-xl p-4">
                <div>
                  <div className="text-xs text-slate-500">Mão de Obra (100%)</div>
                  <div className="text-lg font-black text-slate-800">
                    {formatBrl(Number(selectedPayment.labor_total || 0))}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-emerald-700 font-semibold">
                    Técnico ({Number(selectedPayment.tech_percent ?? TECH_PERCENT_DEFAULT)}%)
                  </div>
                  <div className="text-lg font-black text-emerald-600">
                    {formatBrl(Number(selectedPayment.amount_due || 0))}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-slate-500">
                    Oficina (
                    {Number(
                      selectedPayment.workshop_percent ??
                        Math.max(0, roundMoney(100 - Number(selectedPayment.tech_percent ?? TECH_PERCENT_DEFAULT)))
                    )}
                    %)
                  </div>
                  <div className="text-lg font-bold text-slate-600">
                    {formatBrl(
                      roundMoney(
                        Math.max(
                          0,
                          Number(selectedPayment.labor_total || 0) - Number(selectedPayment.amount_due || 0)
                        )
                      )
                    )}
                  </div>
                </div>
              </div>

              {/* Composição */}
              <div>
                <div className="flex items-center justify-between mb-2">
                  <h4 className="text-xs font-bold text-slate-700 uppercase">
                    Composição ({selectedPaymentItems.length} itens)
                  </h4>
                  {selectedPayment.status === 'pendente' && (
                    <button
                      type="button"
                      onClick={() => openEditPendingModal(selectedPayment)}
                      className="flex items-center gap-1 text-xs font-semibold text-amber-600 hover:text-amber-700"
                    >
                      <Edit3 size={13} /> Editar composição
                    </button>
                  )}
                </div>
                <div className="border border-slate-200 rounded-xl overflow-hidden">
                  {selectedPaymentItems.length === 0 ? (
                    <div className="p-4 text-center text-xs text-slate-400">
                      Nenhum item vinculado (itens removidos no cancelamento ou estorno).
                    </div>
                  ) : (
                    <table className="w-full text-left text-xs">
                      <thead className="bg-slate-50 text-slate-500 border-b border-slate-200">
                        <tr>
                          <th className="px-3 py-2">Origem</th>
                          <th className="px-3 py-2">Cliente / Descrição</th>
                          <th className="px-3 py-2">Pgto OS</th>
                          <th className="px-3 py-2 text-right">Mão de Obra</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {selectedPaymentItems.map(it => (
                          <tr key={it.id}>
                            <td className="px-3 py-2 font-semibold text-slate-700">
                              {it.service_orders?.order_number
                                ? `OS #${String(it.service_orders.order_number).padStart(4, '0')}`
                                : 'Manual'}
                            </td>
                            <td className="px-3 py-2 text-slate-700">
                              {it.service_orders?.customers?.name || it.description}
                            </td>
                            <td className="px-3 py-2 text-slate-500">
                              {it.service_orders?.paid_at ? formatLocalDateBR(it.service_orders.paid_at) : '—'}
                            </td>
                            <td className="px-3 py-2 text-right font-semibold text-slate-800">
                              {formatBrl(Number(it.labor_cost_snapshot || 0))}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>

              {/* AÇÃO: MARCAR COMO PAGO (status = pendente) */}
              {selectedPayment.status === 'pendente' && (
                <div className="border border-amber-200 bg-amber-50/40 rounded-xl p-4 space-y-4">
                  <div className="font-bold text-sm text-slate-800 flex items-center gap-2">
                    <CheckCircle2 size={16} className="text-amber-600" />
                    Registrar Pagamento ao Técnico
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-semibold text-slate-600 mb-1">
                        Data do pagamento *
                      </label>
                      <input
                        type="date"
                        value={payDate}
                        onChange={e => setPayDate(e.target.value)}
                        className="w-full bg-white border border-slate-200 rounded-xl px-3 py-2 text-sm"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-600 mb-1">
                        Forma de pagamento *
                      </label>
                      <select
                        value={payMethod}
                        onChange={e => setPayMethod(e.target.value as TechnicianPaymentMethod)}
                        className="w-full bg-white border border-slate-200 rounded-xl px-3 py-2 text-sm"
                      >
                        {(Object.keys(TECH_PAYMENT_METHOD_LABELS) as TechnicianPaymentMethod[]).map(m => (
                          <option key={m} value={m}>
                            {TECH_PAYMENT_METHOD_LABELS[m]}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-600 mb-1">
                      Comprovante de transferência (foto ou PDF) * — obrigatório
                    </label>
                    <label className="flex items-center justify-center gap-2 border-2 border-dashed border-slate-300 hover:border-amber-400 bg-white rounded-xl p-4 cursor-pointer text-sm text-slate-600 transition-colors">
                      <Upload size={16} className="text-amber-500" />
                      <span>
                        {receiptFile ? receiptFile.name : 'Clique para selecionar foto ou PDF do comprovante'}
                      </span>
                      <input
                        type="file"
                        accept="image/*,application/pdf"
                        className="hidden"
                        onChange={e => setReceiptFile(e.target.files?.[0] || null)}
                      />
                    </label>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <button
                      type="button"
                      disabled={actionLoading}
                      onClick={handleCancelPayment}
                      className="flex items-center gap-1.5 px-3 py-2 rounded-xl border border-red-200 text-red-600 hover:bg-red-50 text-xs font-semibold"
                    >
                      <Ban size={14} /> Cancelar pagamento
                    </button>

                    <button
                      type="button"
                      disabled={actionLoading || !receiptFile}
                      onClick={handleMarkAsPaid}
                      title={!receiptFile ? 'Anexe o comprovante de transferência para liberar este botão' : ''}
                      className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                    >
                      {actionLoading && <Loader2 size={15} className="animate-spin" />}
                      Marcar como pago e gerar Recibo PDF
                    </button>
                  </div>
                </div>
              )}

              {/* SEÇÃO PÓS-PAGAMENTO: COMPROVANTE + RECIBO PDF + FOTO DO RECIBO ASSINADO */}
              {(selectedPayment.status === 'pago' || selectedPayment.status === 'assinado') && (
                <div className="space-y-4">
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3 bg-slate-50 border border-slate-200 rounded-xl p-4 text-sm">
                    <div>
                      <div className="text-xs text-slate-500">Pago em</div>
                      <div className="font-semibold text-slate-800">
                        {selectedPayment.paid_at ? formatLocalDateBR(selectedPayment.paid_at) : '—'} •{' '}
                        {selectedPayment.payment_method
                          ? TECH_PAYMENT_METHOD_LABELS[selectedPayment.payment_method]
                          : '—'}
                      </div>
                    </div>
                    <div className="flex items-center md:justify-end gap-2">
                      {selectedPayment.transfer_receipt_url && (
                        <button
                          type="button"
                          onClick={() => handleOpenPrivateFile(selectedPayment.transfer_receipt_url)}
                          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white border border-slate-200 text-slate-700 hover:bg-slate-100 text-xs font-semibold"
                        >
                          <Paperclip size={13} /> Ver comprovante
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={actionLoading}
                        onClick={() => handleDownloadOrGeneratePdf(selectedPayment)}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-900 text-white text-xs font-semibold"
                      >
                        <Download size={13} /> Recibo PDF
                      </button>
                    </div>
                  </div>

                  {selectedPayment.status === 'pago' && (
                    <div className="border border-blue-200 bg-blue-50/50 rounded-xl p-4 space-y-3">
                      <div className="font-bold text-sm text-blue-900 flex items-center gap-2">
                        <Clock size={16} className="text-blue-600" />
                        Aguardando assinatura do técnico
                      </div>
                      <p className="text-xs text-blue-800">
                        Envie o <strong>Recibo PDF</strong> acima ao técnico. Assim que ele assinar e devolver a foto (ou PDF) do recibo assinado, anexe o arquivo abaixo para concluir.
                      </p>

                      <label className="flex items-center justify-center gap-2 border-2 border-dashed border-blue-300 hover:border-blue-500 bg-white rounded-xl p-4 cursor-pointer text-sm text-slate-700 transition-colors">
                        <Upload size={16} className="text-blue-600" />
                        <span>
                          {signedReceiptFile
                            ? signedReceiptFile.name
                            : 'Selecionar foto ou PDF do recibo assinado pelo técnico'}
                        </span>
                        <input
                          type="file"
                          accept="image/*,application/pdf"
                          className="hidden"
                          onChange={e => setSignedReceiptFile(e.target.files?.[0] || null)}
                        />
                      </label>

                      <div className="flex justify-end">
                        <button
                          type="button"
                          disabled={actionLoading || !signedReceiptFile}
                          onClick={handleAttachSignedReceipt}
                          className="flex items-center gap-2 px-5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          {actionLoading && <Loader2 size={15} className="animate-spin" />}
                          Confirmar recibo assinado
                        </button>
                      </div>
                    </div>
                  )}

                  {selectedPayment.status === 'assinado' && (
                    <div className="border border-emerald-200 bg-emerald-50 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
                      <div className="flex items-center gap-2 text-emerald-800 text-sm">
                        <CheckCircle2 size={18} className="text-emerald-600" />
                        <div>
                          <div className="font-bold">Recibo assinado anexado</div>
                          <div className="text-xs text-emerald-700">
                            Registrado em{' '}
                            {selectedPayment.signed_at
                              ? new Date(selectedPayment.signed_at).toLocaleString('pt-BR')
                              : '—'}
                          </div>
                        </div>
                      </div>
                      {selectedPayment.signature_url && (
                        <button
                          type="button"
                          onClick={() => handleOpenPrivateFile(selectedPayment.signature_url)}
                          className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold"
                        >
                          <ExternalLink size={13} /> Ver foto/PDF assinado
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
