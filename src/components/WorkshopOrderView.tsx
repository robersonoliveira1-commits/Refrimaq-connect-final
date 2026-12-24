import { printHtml } from '../utils/print';
import { compressImageFile } from '../utils/imageCompressor';
import { useState, useEffect, useRef, useCallback } from 'react';
import {
  ArrowLeft, Save, Loader2, Plus, Trash2, CheckCircle2, Package, FileText,
  History, CreditCard, Search, Camera, X, Download, AlertCircle, Wrench,
  QrCode, RotateCcw, ShieldAlert, ClipboardCheck, ArrowRight, User, Clock,
} from 'lucide-react';
import { supabase } from '../lib/supabase';
import { resolveStorageSignedUrl } from '../lib/storageSignedUrl';
import { removeStorageFileIfUnused } from '../lib/storageCleanup';
import { useAuth } from '../lib/auth';
import { formatDateTime } from '../lib/types';
import { fetchCompanyConfig, CompanyConfig, EMPTY_CONFIG } from '../lib/companyConfig';
import {
  calculateOrderFinancials,
  logFinancialAudit,
  logOsStageTransition,
} from '../lib/osStockSync';
import {
  CustomerEquipmentRecord,
  buildEquipmentDisplayLabel,
  findMatchingCustomerEquipment,
  hasMeaningfulEquipmentIdentity,
  mergeEquipmentUpdatePayload,
} from '../lib/equipmentDedupEngine';

interface Customer { id: string; name: string; city: string; phone: string }
interface Technician { id: string; full_name: string }
interface StockProduct { id: string; name: string; unit_price: number; stock_quantity: number }
interface StockService  { id: string; name: string; category: string; price: number; estimated_time: string }

interface OSPart {
  id?: string;
  product_id: string | null;
  part_name: string;
  quantity: number;
  unit_price: number;
}

interface Attachment {
  id: string;
  photo_url: string;
}

interface ServiceOrder {
  id: string;
  order_number: number;
  warranty_type?: string | null;
  customer_id: string;
  technician_id: string | null;
  equipment_id?: string | null;
  visit_type: string;
  priority: string;
  status: string;
  status_financeiro?: string | null;
  data_conclusao?: string | null;
  due_date?: string | null;
  diagnosis: string;
  labor_cost: number;
  payment_method: string | null;
  paid_at: string | null;
  created_at: string;
  updated_at: string;
  created_by: string;
  equip_type: string;
  equip_brand: string;
  equip_model: string;
  equip_serial: string;
  equip_gas: string;
  equip_voltage: string;
  equip_accessories: string;
  equip_condition: string;
  is_rework: boolean;
}

interface StageHistoryEntry {
  id: string;
  from_status: string;
  to_status: string;
  changed_by_name: string;
  notes: string;
  created_at: string;
}

interface OrderBoleto {
  id: string;
  amount: number;
  due_date: string;
  status: 'emitido' | 'pago' | 'vencido';
  notes: string | null;
}

interface HistoryContact {
  id: string;
  subject: string;
  details: string;
  contacted_at: string;
  contact_type: string;
}

const VISIT_TYPES = ['Corretiva', 'Instalação', 'Assepsia', 'Preventiva'];
const PRIORITIES = ['Baixa', 'Média', 'Alta', 'Urgente'];
const STATUSES = [
  'Triagem',
  'Em Diagnóstico',
  'Aguardando Orçamento',
  'Aguardando Aprovação',
  'Aguardando Peças',
  'Em Manutenção',
  'Aguardando Conferência',
  'Concluída',
  'Cancelada',
];
const PAYMENT_METHODS = ['Dinheiro', 'Pix', 'Cartão de Débito', 'Cartão de Crédito', 'Boleto', 'Transferência'];
const REOPEN_QUICK_REASONS = [
  'Técnico encerrou sem peças ou valores',
  'Ajuste de peças ou mão de obra',
  'Correção de diagnóstico ou dados da OS',
  'Ajuste solicitado pelo financeiro',
];

interface Props {
  orderId: string;
  onBack: () => void;
  onMenuClick: () => void;
  onSelectCustomer: (id: string) => void;
}

type Tab = 'details' | 'parts' | 'pdv' | 'history';

export default function WorkshopOrderView({ orderId, onBack, onMenuClick, onSelectCustomer }: Props) {
  const { profile } = useAuth();
  const isAdmin = profile?.role === 'admin';
  const operatorName = profile?.full_name || 'Administrativo';
  const isNew = orderId === 'new';

  const [tab, setTab] = useState<Tab>('details');
  const [showQRModal, setShowQRModal] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(!isNew);
  const [finalizing, setFinalizing] = useState(false);
  const [loadedStatus, setLoadedStatus] = useState<string>('Triagem');
  const [stageHistory, setStageHistory] = useState<StageHistoryEntry[]>([]);
  const [orderBoletos, setOrderBoletos] = useState<OrderBoleto[]>([]);
  const [reopenModalMode, setReopenModalMode] = useState<'reopen' | 'reverse_payment' | null>(null);
  const [reopenReason, setReopenReason] = useState('');
  const [reopenConfirmChecked, setReopenConfirmChecked] = useState(false);
  const [reopening, setReopening] = useState(false);
  const [feedbackBanner, setFeedbackBanner] = useState<{ type: 'success' | 'warning'; message: string } | null>(null);

  // Machine Search States
  const [equipSearchQuery, setEquipSearchQuery] = useState('');
  const [foundEquipments, setFoundEquipments] = useState<any[]>([]);
  const [searchingEquip, setSearchingEquip] = useState(false);
  const [customerEquipments, setCustomerEquipments] = useState<CustomerEquipmentRecord[]>([]);
  const [loadingCustomerEquips, setLoadingCustomerEquips] = useState(false);
  const [isRegisteringNewEquip, setIsRegisteringNewEquip] = useState(false);

  async function searchEquipments(query: string) {
    setEquipSearchQuery(query);
    if (query.trim().length < 3) {
      setFoundEquipments([]);
      return;
    }
    setSearchingEquip(true);
    
    // Fetch all customer equipments to perform local client filtering for partial UUID/CPF and Serials
    const { data: allEq } = await supabase
      .from('customer_equipments')
      .select('*, customers(name)');
      
    if (allEq) {
      const filtered = allEq.filter(eq => 
        (eq.equip_serial || '').toLowerCase().includes(query.toLowerCase()) || 
        eq.id.toLowerCase().substring(0, 8).includes(query.toLowerCase()) ||
        eq.id.toLowerCase().includes(query.toLowerCase())
      );
      setFoundEquipments(filtered.slice(0, 5));
    } else {
      setFoundEquipments([]);
    }
    setSearchingEquip(false);
  }

  const [order, setOrder] = useState<Partial<ServiceOrder>>({
    visit_type: 'Corretiva',
    priority: 'Média',
    status: 'Triagem',
    diagnosis: '',
    labor_cost: 0,
    payment_method: null,
    technician_id: null,
    customer_id: '',
    equip_type: '',
    equip_brand: '',
    equip_model: '',
    equip_serial: '',
    equip_gas: '',
    equip_voltage: '',
    equip_accessories: '',
    equip_condition: '',
    is_rework: false,
    warranty_type: null,
  });

  const [parts, setParts] = useState<OSPart[]>([]);
  const [history, setHistory] = useState<HistoryContact[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [technicians, setTechnicians] = useState<Technician[]>([]);
  const [stockProducts, setStockProducts] = useState<StockProduct[]>([]);
  const [stockServices, setStockServices] = useState<StockService[]>([]);
  const [stockSearch, setStockSearch] = useState('');
  const [stockTab, setStockTab] = useState<'parts' | 'services'>('parts');
  const [customerSearch, setCustomerSearch] = useState('');
  const [showCustomerDropdown, setShowCustomerDropdown] = useState(false);
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null);

  // Attachments
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [deletingPhoto, setDeletingPhoto] = useState<string | null>(null);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Company config (for PDF)
  const [companyConfig, setCompanyConfig] = useState<CompanyConfig>(EMPTY_CONFIG);

  async function loadMeta() {
    const allCustomers: Customer[] = [];
    let from = 0;
    const pageSize = 1000;
    while (true) {
      const { data } = await supabase
        .from('customers')
        .select('id,name,city,phone')
        .order('name')
        .range(from, from + pageSize - 1);
      if (!data || data.length === 0) break;
      allCustomers.push(...(data as unknown as Customer[]));
      if (data.length < pageSize) break;
      from += pageSize;
    }

    const [{ data: tech }, { data: stock }, { data: svc }, cfg] = await Promise.all([
      supabase.from('user_profiles').select('id,full_name').eq('active', true),
      supabase.from('products').select('id,name,unit_price,stock_quantity').eq('active', true).order('name'),
      supabase.from('services').select('id,name,category,price,estimated_time').eq('active', true).order('name'),
      fetchCompanyConfig(),
    ]);
    setCustomers(allCustomers);
    setTechnicians((tech as unknown as Technician[]) ?? []);
    setStockProducts((stock as unknown as StockProduct[]) ?? []);
    setStockServices((svc as unknown as StockService[]) ?? []);
    setCompanyConfig(cfg);
  }

  const loadOrder = useCallback(async () => {
    setLoading(true);
    const { data: o } = await supabase
      .from('service_orders')
      .select('*')
      .eq('id', orderId)
      .single();
    if (o) {
      const loaded = o as ServiceOrder;
      setOrder(loaded);
      setLoadedStatus(loaded.status || 'Triagem');
      const c = (await supabase.from('customers').select('id,name,city,phone').eq('id', loaded.customer_id).single()).data;
      if (c) setSelectedCustomer(c as unknown as Customer);
    }

    const [
      { data: p },
      { data: h },
      { data: att },
      { data: stHist },
      { data: boletosData },
      { data: freshStock },
    ] = await Promise.all([
      supabase.from('service_order_parts').select('*').eq('service_order_id', orderId).order('created_at'),
      supabase.from('contacts').select('id,subject,details,contacted_at,contact_type').eq('customer_id', o?.customer_id ?? '').order('contacted_at', { ascending: false }).limit(30),
      supabase.from('service_order_attachments').select('id,photo_url').eq('service_order_id', orderId).order('created_at'),
      supabase.from('os_stage_history').select('id,from_status,to_status,changed_by_name,notes,created_at').eq('service_order_id', orderId).order('created_at', { ascending: false }),
      supabase.from('boletos').select('id,amount,due_date,status,notes').eq('service_order_id', orderId).order('created_at', { ascending: false }),
      supabase.from('products').select('id,name,unit_price,stock_quantity').eq('active', true).order('name'),
    ]);

    const loadedParts = ((p as unknown as OSPart[]) ?? []).slice();
    const legacyLabor = Number((o as ServiceOrder | null)?.labor_cost) || 0;
    const hasServiceRows = loadedParts.some(part => !part.product_id);
    if (legacyLabor > 0 && !hasServiceRows) {
      loadedParts.push({
        product_id: null,
        part_name: 'Mão de obra / Serviço (lançamento anterior)',
        quantity: 1,
        unit_price: legacyLabor,
      });
    }

    setParts(loadedParts);
    setHistory((h as unknown as HistoryContact[]) ?? []);
    const rawAttachments = (att as unknown as Attachment[]) ?? [];
    const signedAttachments = await Promise.all(
      rawAttachments.map(async (item) => ({
        ...item,
        photo_url: await resolveStorageSignedUrl(item.photo_url, 'service-order-attachments'),
      }))
    );
    setAttachments(signedAttachments);
    setStageHistory((stHist as unknown as StageHistoryEntry[]) ?? []);
    setOrderBoletos((boletosData as unknown as OrderBoleto[]) ?? []);
    if (freshStock) {
      setStockProducts(freshStock as unknown as StockProduct[]);
    }

    setLoading(false);
  }, [orderId]);

  useEffect(() => {
    loadMeta();
    if (!isNew) loadOrder();
  }, [isNew, loadOrder]);

  useEffect(() => {
    const cid = order.customer_id;
    if (!cid) {
      setCustomerEquipments([]);
      return;
    }
    let cancelled = false;
    setLoadingCustomerEquips(true);
    supabase
      .from('customer_equipments')
      .select('id, customer_id, equip_type, equip_brand, equip_model, equip_serial, equip_gas, equip_voltage, created_at')
      .eq('customer_id', cid)
      .order('created_at', { ascending: false })
      .then(({ data }) => {
        if (cancelled) return;
        const list = (data as unknown as CustomerEquipmentRecord[]) ?? [];
        setCustomerEquipments(list);
        setLoadingCustomerEquips(false);

        // Na abertura de OS nova, se o cliente só tem 1 máquina cadastrada e ainda não há vínculo/dados digitados, pré-seleciona automaticamente
        if (isNew && list.length === 1) {
          setOrder(prev => {
            if (prev.equipment_id || hasMeaningfulEquipmentIdentity(prev)) return prev;
            const only = list[0];
            return {
              ...prev,
              equipment_id: only.id,
              equip_type: only.equip_type || '',
              equip_brand: only.equip_brand || '',
              equip_model: only.equip_model || '',
              equip_serial: only.equip_serial || '',
              equip_gas: only.equip_gas || '',
              equip_voltage: only.equip_voltage || '',
            };
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [order.customer_id, isNew]);

  function applyExistingEquipment(eq: CustomerEquipmentRecord) {
    setIsRegisteringNewEquip(false);
    setOrder(o => ({
      ...o,
      equipment_id: eq.id,
      equip_type: eq.equip_type || '',
      equip_brand: eq.equip_brand || '',
      equip_model: eq.equip_model || '',
      equip_serial: eq.equip_serial || '',
      equip_gas: eq.equip_gas || '',
      equip_voltage: eq.equip_voltage || '',
    }));
  }

  async function handleOpenQRModal() {
    if (!order.equipment_id && hasMeaningfulEquipmentIdentity(order)) {
      setSaving(true);
      const eqId = await syncEquipmentRecord();
      if (eqId && order.id) {
        await supabase
          .from('service_orders')
          .update({ equipment_id: eqId })
          .eq('id', order.id);
        setOrder(o => ({ ...o, equipment_id: eqId }));
      }
      setSaving(false);
    }
    setShowQRModal(true);
  }

  async function handlePrintQRCode() {
    const qrUrl = `${window.location.origin}/?publicEquipmentId=${order.equipment_id || ''}`;
    const html = `
<!DOCTYPE html>
<html>
<head>
  <title>Etiqueta Equipamento</title>
  <style>
    @page { 
      size: 100mm; 
      margin: 0; 
    }
    html, body {
      margin: 0;
      padding: 0;
      width: 100mm;
      height: auto;
      box-sizing: border-box;
      font-family: sans-serif;
      background-color: #fff;
    }
    .label-card {
      padding: 5mm;
      width: 100mm;
      box-sizing: border-box;
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
      margin: 0 auto;
    }
    .header {
      font-weight: bold;
      color: #000;
      font-size: 24px;
      width: 100%;
      border-bottom: 2px solid #000;
      padding-bottom: 5px;
      margin-top: 0;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      text-align: center;
    }
    .qr-code {
      margin: 5mm auto;
      width: 60mm;
      height: 60mm;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .qr-code img {
      width: 100%;
      height: 100%;
    }
    .details {
      text-align: left;
      font-size: 18px;
      color: #000;
      width: 100%;
      line-height: 1.5;
      margin-top: 5mm;
    }
    .details div {
      margin-bottom: 2mm;
      word-wrap: break-word;
    }
    .details span {
      font-weight: bold;
      color: #000;
    }
  </style>
</head>
<body>
  <div class="label-card">
    <div class="header">REFRIMAQ CONNECT</div>
    <div class="qr-code">
      <img src="https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(qrUrl)}" />
    </div>
    <div class="details">
      <div><span>Equipamento:</span> ${order.equip_type || '—'}</div>
      <div><span>Marca/Mod:</span> ${order.equip_brand || '—'} / ${order.equip_model || '—'}</div>
      <div><span>Nº Série:</span> ${order.equip_serial || '—'}</div>
      <div><span>CPF Máquina:</span> ${order.equipment_id ? order.equipment_id.substring(0, 8).toUpperCase() : '—'}</div>
      <div style="font-size: 15px; white-space: normal; line-height: 1.3;"><span>Cliente:</span> ${selectedCustomer?.name || '—'}</div>
    </div>
  </div>
</body>
</html>
    `;
    printHtml(html, `Etiqueta_Equipamento_${order.equip_serial || 'S-N'}.pdf`);
  }

  async function syncEquipmentRecord(): Promise<string | null> {
    if (!order.customer_id) return order.equipment_id || null;

    // 1. Carrega todas as máquinas do cliente para deduplicação inteligente (ID, S/N normalizado ou assinatura)
    const { data: existingRows } = await supabase
      .from('customer_equipments')
      .select('id, customer_id, equip_type, equip_brand, equip_model, equip_serial, equip_gas, equip_voltage')
      .eq('customer_id', order.customer_id);
    const existingList = (existingRows as unknown as CustomerEquipmentRecord[]) ?? [];

    const { match } = findMatchingCustomerEquipment(order, existingList);

    if (match) {
      const merged = mergeEquipmentUpdatePayload(match, order);
      await supabase
        .from('customer_equipments')
        .update(merged)
        .eq('id', match.id);
      return match.id;
    }

    // 2. Sem match: NUNCA cria máquina fantasma vazia (exige S/N válido ou Marca + Modelo)
    if (!hasMeaningfulEquipmentIdentity(order)) {
      return null;
    }

    const insertPayload = {
      customer_id: order.customer_id,
      equip_type: (order.equip_type || '').trim(),
      equip_brand: (order.equip_brand || '').trim(),
      equip_model: (order.equip_model || '').trim(),
      equip_serial: (order.equip_serial || '').trim(),
      equip_gas: (order.equip_gas || '').trim(),
      equip_voltage: (order.equip_voltage || '').trim(),
    };

    const { data, error } = await supabase
      .from('customer_equipments')
      .insert(insertPayload)
      .select('id')
      .single();

    if (error && error.code === '23505') {
      // Condição de corrida no índice único: recarrega e vincula à máquina já existente
      const { data: refreshed } = await supabase
        .from('customer_equipments')
        .select('id, customer_id, equip_type, equip_brand, equip_model, equip_serial, equip_gas, equip_voltage')
        .eq('customer_id', order.customer_id);
      const retry = findMatchingCustomerEquipment(
        order,
        (refreshed as unknown as CustomerEquipmentRecord[]) ?? []
      );
      if (retry.match) return retry.match.id;
    }

    return data ? (data as { id: string }).id : null;
  }

  async function persistPartsForOrder(targetOrderId: string): Promise<void> {
    const { data: existingParts } = await supabase
      .from('service_order_parts')
      .select('id')
      .eq('service_order_id', targetOrderId);
    const existingIds = new Set((existingParts ?? []).map((p: { id: string }) => p.id));
    const currentIds = new Set(parts.map(p => p.id).filter(Boolean));
    for (const id of existingIds) {
      if (!currentIds.has(id)) {
        await supabase.from('service_order_parts').delete().eq('id', id);
      }
    }
    for (const part of parts) {
      if (part.id && existingIds.has(part.id)) {
        await supabase
          .from('service_order_parts')
          .update({
            part_name: part.part_name,
            quantity: part.quantity,
            unit_price: part.unit_price,
          })
          .eq('id', part.id);
      } else if (!part.id) {
        await supabase
          .from('service_order_parts')
          .insert({
            product_id: part.product_id,
            part_name: part.part_name,
            quantity: part.quantity,
            unit_price: part.unit_price,
            service_order_id: targetOrderId,
          });
      }
    }
  }

  async function save() {
    if (!order.customer_id) { alert('Selecione um cliente.'); return; }
    if (!isNew && (loadedStatus === 'Concluída' || loadedStatus === 'Cancelada') && order.status !== loadedStatus) {
      alert('OS concluída ou cancelada não pode regredir de status manualmente. Utilize o botão oficial de "Reabrir OS".');
      return;
    }
    if (!isNew && (order.status === 'Concluída' || order.status === 'Cancelada') && loadedStatus !== order.status) {
      alert('Para concluir ou cancelar a OS com controle de estoque e financeiro, utilize os botões na aba "Acerto Financeiro".');
      return;
    }

    setSaving(true);
    const equipmentId = await syncEquipmentRecord();
    const { laborCost } = calculateOrderFinancials(parts, order.labor_cost, false);

    // Normalize status_financeiro to valid lowercase enum to satisfy DB trigger
    const rawFinStatus = (order.status_financeiro ?? '').toString().trim().toLowerCase();
    const normalizedFinStatus = ['pendente', 'pago', 'atrasado', 'cancelada'].includes(rawFinStatus)
      ? rawFinStatus
      : 'pendente';

    const { id: _omitId, order_number: _omitOrderNum, created_at: _omitCreatedAt, ...editableOrderFields } =
      order as Partial<ServiceOrder> & { created_at?: string };
    void _omitId;
    void _omitOrderNum;
    void _omitCreatedAt;

    const orderToSave = {
      ...editableOrderFields,
      equipment_id: equipmentId,
      labor_cost: laborCost,
      status_financeiro: normalizedFinStatus,
      updated_at: new Date().toISOString(),
    };

    if (isNew) {
      const { data, error: insertErr } = await supabase
        .from('service_orders')
        .insert({ ...orderToSave })
        .select()
        .single();
      if (insertErr || !data) {
        setSaving(false);
        alert(`Erro ao criar a Ordem de Serviço: ${insertErr?.message || 'falha inesperada'}`);
        return;
      }
      const newId = (data as ServiceOrder).id;
      for (const part of parts) {
        await supabase.from('service_order_parts').insert({
          product_id: part.product_id,
          part_name: part.part_name,
          quantity: part.quantity,
          unit_price: part.unit_price,
          service_order_id: newId,
        });
      }
      await logOsStageTransition({
        orderId: newId,
        fromStatus: '',
        toStatus: orderToSave.status || 'Triagem',
        userName: operatorName,
        userId: profile?.id,
        notes: 'OS aberta no painel administrativo',
      });
      setSaving(false);
      onBack();
      return;
    } else {
      const { error: updateErr } = await supabase
        .from('service_orders')
        .update(orderToSave)
        .eq('id', orderId);
      if (updateErr) {
        setSaving(false);
        alert(`Erro ao salvar a Ordem de Serviço: ${updateErr.message}`);
        return;
      }
      await persistPartsForOrder(orderId);
      if (order.status && order.status !== loadedStatus) {
        await logOsStageTransition({
          orderId,
          fromStatus: loadedStatus,
          toStatus: order.status,
          userName: operatorName,
          userId: profile?.id,
          notes: 'Alteração manual de status na Oficina',
        });
      }
    }
    setSaving(false);
    onBack();
  }

  async function finalizeOS() {
    if (!order.customer_id) { alert('Selecione um cliente.'); return; }
    const financials = calculateOrderFinancials(parts, order.labor_cost, false);

    if (financials.grandTotal === 0 && !order.warranty_type) {
      const proceedZero = window.confirm(
        'Esta OS está com valor total R$ 0,00 (nenhuma peça ou serviço com valor lançado). Deseja concluir e liberar para o Financeiro mesmo assim?'
      );
      if (!proceedZero) return;
    }

    setFinalizing(true);
    try {
      const now = new Date().toISOString();
      const equipmentId = await syncEquipmentRecord();
      const isAlreadyPaid = order.status_financeiro === 'pago' || Boolean(order.paid_at);

      await persistPartsForOrder(orderId);

      // Persist edited OS metadata while keeping current status so rpc_finalize_os
      // validates 'Aguardando Conferência' and executes atomic stock deduction FOR UPDATE
      const { error: prepErr } = await supabase.from('service_orders').update({
        ...order,
        equipment_id: equipmentId,
        status: loadedStatus,
        labor_cost: financials.laborCost,
        status_financeiro: isAlreadyPaid ? 'pago' : 'pendente',
        updated_at: now,
      }).eq('id', orderId);

      if (prepErr) {
        throw new Error(prepErr.message);
      }

      // Atomic DB RPC: validates active admin, checks 'Aguardando Conferência',
      // locks & deducts stock FOR UPDATE, sets status='Concluída' + history + audit
      const { error: rpcFinalizeErr } = await supabase.rpc('rpc_finalize_os', {
        p_order_id: orderId,
      });

      if (rpcFinalizeErr) {
        throw new Error(rpcFinalizeErr.message);
      }

      // Synchronize unpaid boletos if OS total changed
      const unpaidBoletos = orderBoletos.filter(b => b.status !== 'pago');
      let updatedBoletosCount = 0;
      for (const boleto of unpaidBoletos) {
        if (Math.abs((Number(boleto.amount) || 0) - financials.grandTotal) > 0.01) {
          const prevAmt = Number(boleto.amount) || 0;
          const noteSuffix = `[Reajuste administrativo por ${operatorName} em ${new Date().toLocaleDateString('pt-BR')}: R$ ${prevAmt.toFixed(2)} -> R$ ${financials.grandTotal.toFixed(2)}]`;
          const newNotes = boleto.notes ? `${boleto.notes} | ${noteSuffix}` : noteSuffix;
          await supabase
            .from('boletos')
            .update({ amount: financials.grandTotal, notes: newNotes })
            .eq('id', boleto.id);
          await logFinancialAudit({
            actionType: 'update',
            tableName: 'boletos',
            recordId: boleto.id,
            userName: operatorName,
            changes: {
              action: 'sync_boleto_amount_after_os_adjustment',
              service_order_id: orderId,
              previous_amount: prevAmt,
              new_amount: financials.grandTotal,
            },
          });
          updatedBoletosCount += 1;
        }
      }

      const wasReopenedBefore = stageHistory.some(h => h.from_status === 'Concluída');
      await logOsStageTransition({
        orderId,
        fromStatus: loadedStatus,
        toStatus: 'Concluída',
        userName: operatorName,
        userId: profile?.id,
        notes: wasReopenedBefore
          ? `OS reconcluída após ajuste administrativo (Total: R$ ${financials.grandTotal.toFixed(2)})`
          : `Conferência administrativa concluída — liberada para o Financeiro (Total: R$ ${financials.grandTotal.toFixed(2)})`,
      });

      if (wasReopenedBefore) {
        await logFinancialAudit({
          actionType: 'update',
          tableName: 'service_orders',
          recordId: orderId,
          userName: operatorName,
          changes: {
            action: 'reconclude_os_after_adjustment',
            parts_total: financials.partsTotal,
            labor_cost: financials.laborCost,
            grand_total: financials.grandTotal,
            updated_unpaid_boletos: updatedBoletosCount,
          },
        });
      }

      if (updatedBoletosCount > 0) {
        setFeedbackBanner({
          type: 'warning',
          message: `OS concluída e liberada ao Financeiro! ${updatedBoletosCount} boleto(s) em aberto tiveram o valor atualizado para R$ ${financials.grandTotal.toFixed(2)} — lembre-se de reimprimir o boleto atualizado no módulo Financeiro.`,
        });
      } else {
        setFeedbackBanner({
          type: 'success',
          message: `OS #${String(order.order_number ?? 0).padStart(4, '0')} concluída e liberada para o Financeiro com total de R$ ${financials.grandTotal.toFixed(2)}.`,
        });
      }

      await loadOrder();
    } catch (err) {
      console.error(err);
      const msg = err instanceof Error ? err.message : 'Erro ao concluir a Ordem de Serviço.';
      alert(msg);
    } finally {
      setFinalizing(false);
    }
  }

  async function handleConfirmReopen() {
    if (!reopenModalMode) return;
    const reversePayment = reopenModalMode === 'reverse_payment';
    const trimmedReason = reopenReason.trim();
    const minLen = reversePayment ? 10 : 5;
    if (trimmedReason.length < minLen) return;
    if (reversePayment && !reopenConfirmChecked) return;

    setReopening(true);
    try {
      const now = new Date().toISOString();
      const previousFinancials = calculateOrderFinancials(parts, order.labor_cost, true);

      // If payment was reversed, revert payment flags and paid boletos BEFORE calling rpc_reopen_os
      let reversedBoletosCount = 0;
      if (reversePayment) {
        const { error: revPayErr } = await supabase
          .from('service_orders')
          .update({
            status_financeiro: 'pendente',
            paid_at: null,
            updated_at: now,
          })
          .eq('id', orderId);
        if (revPayErr) throw new Error(revPayErr.message);

        const paidBoletos = orderBoletos.filter(b => b.status === 'pago');
        for (const boleto of paidBoletos) {
          const noteSuffix = `[Estorno administrativo por ${operatorName} em ${new Date().toLocaleDateString('pt-BR')}: ${trimmedReason}]`;
          const newNotes = boleto.notes ? `${boleto.notes} | ${noteSuffix}` : noteSuffix;
          await supabase
            .from('boletos')
            .update({ status: 'emitido', paid_at: null, notes: newNotes })
            .eq('id', boleto.id);
          reversedBoletosCount += 1;
        }
      }

      // Atomic DB RPC: validates active admin, blocks paid OS, reverses net deducted stock FOR UPDATE,
      // sets status='Aguardando Conferência', logs os_stage_history & financial_audit_logs
      const { error: rpcReopenErr } = await supabase.rpc('rpc_reopen_os', {
        p_order_id: orderId,
        p_reason: reversePayment
          ? `[ESTORNO DE PAGAMENTO + REABERTURA] ${trimmedReason}`
          : trimmedReason,
      });

      if (rpcReopenErr) {
        throw new Error(rpcReopenErr.message);
      }

      if (reversePayment) {
        await logFinancialAudit({
          actionType: 'update',
          tableName: 'service_orders',
          recordId: orderId,
          userName: operatorName,
          changes: {
            action: 'reverse_payment_and_reopen_os',
            reason: trimmedReason,
            previous_status: order.status,
            new_status: 'Aguardando Conferência',
            previous_status_financeiro: order.status_financeiro ?? 'pendente',
            previous_paid_at: order.paid_at ?? null,
            previous_payment_method: order.payment_method ?? null,
            previous_total: previousFinancials.grandTotal,
            boletos_reverted: reversedBoletosCount,
          },
        });
      }

      setReopenModalMode(null);
      setReopenReason('');
      setReopenConfirmChecked(false);
      await loadOrder();
      setTab('parts');
      setFeedbackBanner({
        type: 'success',
        message: reversePayment
          ? 'Pagamento estornado e OS reaberta para edição! Ajuste as peças e valores e clique em "Concluir OS e Liberar para Financeiro" ao finalizar.'
          : 'OS reaberta para conferência administrativa! Lance as peças e valores de manutenção e clique em "Concluir OS e Liberar para Financeiro" ao finalizar.',
      });
    } catch (err) {
      console.error(err);
      alert(err instanceof Error ? err.message : 'Erro ao reabrir a Ordem de Serviço.');
    } finally {
      setReopening(false);
    }
  }

  const [canceling, setCanceling] = useState(false);

  async function cancelOS() {
    if (order.status_financeiro === 'pago' || Boolean(order.paid_at)) {
      alert('Esta OS já consta como PAGA. Execute primeiro "Estornar Pagamento e Reabrir OS" antes de cancelar.');
      return;
    }
    if (!window.confirm('Tem certeza que deseja cancelar esta Ordem de Serviço? Esta ação não pode ser desfeita e os lançamentos serão ajustados.')) return;
    setCanceling(true);

    try {
      const { error: rpcCancelErr } = await supabase.rpc('rpc_cancel_os', {
        p_order_id: orderId,
        p_reason: 'OS cancelada pelo operador administrativo',
      });
      if (rpcCancelErr) {
        throw new Error(rpcCancelErr.message);
      }

      await loadOrder();
    } catch (err) {
      console.error(err);
      alert(err instanceof Error ? err.message : 'Erro ao cancelar a Ordem de Serviço.');
    } finally {
      setCanceling(false);
    }
  }

  function addManualPart() {
    setParts(p => [...p, { product_id: null, part_name: '', quantity: 1, unit_price: 0 }]);
  }

  function addStockPart(prod: StockProduct) {
    setParts(p => [...p, { product_id: prod.id, part_name: prod.name, quantity: 1, unit_price: prod.unit_price }]);
  }

  function addStockService(svc: StockService) {
    setParts(p => [...p, { product_id: null, part_name: svc.name, quantity: 1, unit_price: svc.price }]);
  }

  function removePart(idx: number) {
    setParts(p => p.filter((_, i) => i !== idx));
  }

  function updatePart(idx: number, field: keyof OSPart, value: string | number | null) {
    setParts(p => p.map((part, i) => i === idx ? { ...part, [field]: value } : part));
  }

  async function handlePhotoUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    if (files.length === 0 || isNew) return;
    setUploadingPhoto(true);
    try {
      for (const file of files) {
        const fileToUpload = await compressImageFile(file, 1200, 1200, 0.75);
        const path = `${orderId}/${Date.now()}-${Math.random().toString(36).slice(2, 7)}.jpg`;
        const { error } = await supabase.storage.from('service-order-attachments').upload(path, fileToUpload, { upsert: true });
        if (error) { alert(`Erro ao enviar foto "${file.name}".`); continue; }
        const { data: urlData } = supabase.storage.from('service-order-attachments').getPublicUrl(path);
        const { data: att } = await supabase
          .from('service_order_attachments')
          .insert({ service_order_id: orderId, photo_url: urlData.publicUrl })
          .select('id,photo_url')
          .single();
        if (att) {
          const typedAtt = att as unknown as Attachment;
          const signedUrl = await resolveStorageSignedUrl(typedAtt.photo_url, 'service-order-attachments');
          setAttachments(a => [...a, { ...typedAtt, photo_url: signedUrl }]);
        }
      }
    } catch (err) {
      console.error('Erro na compressao/upload da foto:', err);
      alert('Erro ao processar imagem.');
    } finally {
      setUploadingPhoto(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  async function deleteAttachment(att: Attachment) {
    setDeletingPhoto(att.id);
    const { error } = await supabase.from('service_order_attachments').delete().eq('id', att.id);
    if (!error) {
      await removeStorageFileIfUnused(att.photo_url);
      setAttachments(a => a.filter(x => x.id !== att.id));
    }
    setDeletingPhoto(null);
  }

  const handleDownloadPhoto = async (url: string, index: number) => {
    try {
      const response = await fetch(url);
      const blob = await response.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      const extension = url.split('.').pop()?.split('?')[0] || 'jpg';
      const orderNum = order.order_number ? String(order.order_number).padStart(4, '0') : 'OS';
      a.download = `OS_${orderNum}_foto_${index + 1}.${extension}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(blobUrl);
    } catch (e) {
      console.error(e);
      window.open(url, '_blank');
    }
  };

  function exportPDF() {
    const totalParts = parts.filter(p => p.product_id).reduce((s, p) => s + p.quantity * p.unit_price, 0);
    const totalServices = parts.filter(p => !p.product_id).reduce((s, p) => s + p.quantity * p.unit_price, 0);
    const totalAmount = totalParts + totalServices;
    const tech = technicians.find(t => t.id === order.technician_id);
    const cfg = companyConfig;

    const photosHtml = attachments.length > 0
      ? `<div class="photos-grid">${attachments.map(a => `<img src="${a.photo_url}" alt="Foto do atendimento" />`).join('')}</div>`
      : '';

    const partsRows = parts.length > 0
      ? parts.map(p => `
          <tr>
            <td>${p.part_name}</td>
            <td class="center">${p.quantity}</td>
            <td class="right">R$ ${p.unit_price.toFixed(2)}</td>
            <td class="right">R$ ${(p.quantity * p.unit_price).toFixed(2)}</td>
          </tr>`).join('')
      : '<tr><td colspan="4" class="center muted">Nenhuma peça registrada</td></tr>';

    const logoHtml = cfg.logo_url
      ? `<img src="${cfg.logo_url}" alt="Logo" style="height:72px;object-fit:contain;max-width:200px;" />`
      : '';

    const companyBlock = `
      <div style="display:flex;align-items:center;gap:12px;">
        ${logoHtml}
        <div>
          <div style="font-size:18px;font-weight:800;color:#1e293b;">${cfg.company_name || 'Empresa'}</div>
          ${cfg.razao_social ? `<div style="font-size:11px;color:#64748b;">${cfg.razao_social}</div>` : ''}
          ${cfg.cnpj ? `<div style="font-size:11px;color:#64748b;">CNPJ: ${cfg.cnpj}</div>` : ''}
          ${cfg.address ? `<div style="font-size:11px;color:#64748b;">${cfg.address}</div>` : ''}
          ${cfg.phone || cfg.email ? `<div style="font-size:11px;color:#64748b;">${[cfg.phone, cfg.email].filter(Boolean).join(' · ')}</div>` : ''}
        </div>
      </div>`;

    const pixBlock = (cfg.pix_key || cfg.bank_name) ? `
      <div style="margin-top:8px;padding:8px 12px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:6px;font-size:11px;color:#166534;">
        ${cfg.pix_key ? `<strong>Chave PIX (${cfg.pix_key_type || 'PIX'}):</strong> ${cfg.pix_key}` : ''}
        ${cfg.bank_name ? ` &nbsp;·&nbsp; <strong>Banco:</strong> ${cfg.bank_name}` : ''}
        ${cfg.agency ? ` Ag. ${cfg.agency}` : ''}
        ${cfg.account_number ? ` Cc. ${cfg.account_number}` : ''}
        ${cfg.account_holder ? ` — ${cfg.account_holder}` : ''}
      </div>` : '';

    const footerText = [cfg.pdf_footer, cfg.warranty_policy, cfg.os_notes].filter(Boolean).join(' | ');

    const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8" />
<title>OS #${String(order.order_number ?? 0).padStart(4, '0')}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: 'Segoe UI', Arial, sans-serif; font-size: 13px; color: #1e293b; padding: 32px; }
  .os-header { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 24px; padding-bottom: 16px; border-bottom: 2px solid #f59e0b; }
  .os-title { font-size: 22px; font-weight: 800; color: #1e293b; }
  .badge { display: inline-block; background: #f59e0b; color: #fff; font-size: 11px; font-weight: 700; padding: 3px 10px; border-radius: 999px; margin-top: 4px; }
  .meta { text-align: right; color: #64748b; font-size: 12px; line-height: 1.6; }
  section { margin-bottom: 20px; page-break-inside: avoid; break-inside: avoid; }
  .section-title { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.08em; color: #94a3b8; margin-bottom: 8px; }
  .card { border: 1px solid #e2e8f0; border-radius: 8px; padding: 14px 16px; page-break-inside: avoid; break-inside: avoid; }
  .info-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px 24px; }
  .info-grid-3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px 24px; }
  .info-item label { font-size: 11px; color: #94a3b8; display: block; margin-bottom: 2px; }
  .info-item span { font-weight: 600; color: #1e293b; }
  .diagnosis { white-space: pre-wrap; color: #475569; line-height: 1.5; }
  table { width: 100%; border-collapse: collapse; }
  th { background: #f8fafc; padding: 8px 10px; text-align: left; font-size: 11px; font-weight: 700; color: #64748b; text-transform: uppercase; letter-spacing: 0.06em; border-bottom: 1px solid #e2e8f0; }
  td { padding: 8px 10px; border-bottom: 1px solid #f1f5f9; font-size: 12px; }
  tr { page-break-inside: avoid; break-inside: avoid; }
  .center { text-align: center; }
  .right { text-align: right; }
  .muted { color: #94a3b8; }
  .totals { margin-top: 8px; border-top: 2px solid #f1f5f9; }
  .totals td { font-weight: 600; }
  .total-row td { font-size: 14px; font-weight: 800; color: #16a34a; }
  .photos-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin-top: 8px; }
  .photos-grid img { width: 100%; height: 140px; object-fit: cover; border-radius: 6px; border: 1px solid #e2e8f0; page-break-inside: avoid; break-inside: avoid; }
  .footer { margin-top: 32px; padding-top: 12px; border-top: 1px solid #e2e8f0; font-size: 11px; color: #94a3b8; page-break-inside: avoid; break-inside: avoid; }
  @media print { 
    @page { margin: 10mm; }
    body { padding: 0; font-size: 10px; } 
    .os-title { font-size: 18px; }
    .card { padding: 8px 10px; }
    section { margin-bottom: 12px; }
    .photos-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; }
    .photos-grid img { width: 100%; height: 40vh; object-fit: contain; }
    td, th { padding: 4px 6px; font-size: 10px; }
    .info-item label, .section-title { font-size: 9px; }
  }
</style>
</head>
<body>

<!-- Company header -->
<div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:20px;padding-bottom:16px;border-bottom:2px solid #f59e0b;">
  ${companyBlock}
  <div style="text-align:right;">
    <div style="font-size:22px;font-weight:800;">OS #${String(order.order_number ?? 0).padStart(4, '0')}</div>
    <div class="badge">${order.status ?? ''}</div>
    <div style="font-size:11px;color:#64748b;margin-top:6px;line-height:1.6;">
      <div><strong>Tipo:</strong> ${order.visit_type ?? ''}</div>
      <div><strong>Prioridade:</strong> ${order.priority ?? ''}</div>
      <div><strong>Emissão:</strong> ${new Date(order.created_at ?? Date.now()).toLocaleDateString('pt-BR')}</div>
      ${order.paid_at ? `<div><strong>Pago em:</strong> ${new Date(order.paid_at).toLocaleDateString('pt-BR')}</div>` : ''}
    </div>
  </div>
</div>

<section>
  <div class="section-title">Cliente</div>
  <div class="card">
    <div class="info-grid">
      <div class="info-item"><label>Nome</label><span>${selectedCustomer?.name ?? '—'}</span></div>
      <div class="info-item"><label>Cidade</label><span>${selectedCustomer?.city ?? '—'}</span></div>
      <div class="info-item"><label>Telefone</label><span>${selectedCustomer?.phone ?? '—'}</span></div>
      <div class="info-item"><label>Técnico</label><span>${tech?.full_name ?? '— Não atribuído —'}</span></div>
    </div>
  </div>
</section>

${(order.equip_type || order.equip_brand || order.equip_model || order.equip_serial || order.equip_gas || order.equip_voltage || order.equip_accessories || order.equip_condition) ? `
<section>
  <div class="section-title">Identificação do Equipamento</div>
  <div class="card">
    <div class="info-grid-3">
      ${order.equip_type ? `<div class="info-item"><label>Tipo de Equipamento</label><span>${order.equip_type}</span></div>` : ''}
      ${order.equip_gas ? `<div class="info-item"><label>Gás Refrigerante</label><span>${order.equip_gas}</span></div>` : ''}
      ${order.equip_brand ? `<div class="info-item"><label>Marca</label><span>${order.equip_brand}</span></div>` : ''}
      ${order.equip_model ? `<div class="info-item"><label>Modelo</label><span>${order.equip_model}</span></div>` : ''}
      ${order.equip_serial ? `<div class="info-item"><label>Nº de Série / Patrimônio</label><span style="font-family:monospace">${order.equip_serial}</span></div>` : ''}
      ${order.equip_voltage ? `<div class="info-item"><label>Voltagem</label><span>${order.equip_voltage}</span></div>` : ''}
    </div>
    ${order.equip_accessories ? `<div style="margin-top:10px;"><label style="font-size:11px;color:#94a3b8;display:block;margin-bottom:2px;">Acessórios Inclusos e Conexões</label><p style="color:#475569;white-space:pre-wrap;">${order.equip_accessories.replace(/</g, '&lt;')}</p></div>` : ''}
    ${order.equip_condition ? `<div style="margin-top:10px;"><label style="font-size:11px;color:#94a3b8;display:block;margin-bottom:2px;">Estado Geral de Conservação</label><p style="color:#475569;white-space:pre-wrap;">${order.equip_condition.replace(/</g, '&lt;')}</p></div>` : ''}
  </div>
</section>` : ''}

<section>
  <div class="section-title">Diagnóstico / Descrição</div>
  <div class="card">
    <p class="diagnosis">${order.diagnosis ? order.diagnosis.replace(/</g, '&lt;') : 'Não informado.'}</p>
  </div>
</section>

<section>
  <div class="section-title">Peças e Serviços</div>
  <div class="card" style="padding: 0; overflow: hidden;">
    <table>
      <thead>
        <tr>
          <th>Descrição</th>
          <th class="center">Qtd.</th>
          <th class="right">Unit.</th>
          <th class="right">Total</th>
        </tr>
      </thead>
      <tbody>
        ${partsRows}
      </tbody>
      <tfoot class="totals">
        <tr>
          <td colspan="3" class="right">Peças</td>
          <td class="right">R$ ${totalParts.toFixed(2)}</td>
        </tr>
        <tr>
          <td colspan="3" class="right">Serviços</td>
          <td class="right">R$ ${totalServices.toFixed(2)}</td>
        </tr>
        <tr class="total-row">
          <td colspan="3" class="right">Total</td>
          <td class="right">R$ ${totalAmount.toFixed(2)}</td>
        </tr>
      </tfoot>
    </table>
  </div>
</section>

${order.payment_method ? `
<section>
  <div class="section-title">Pagamento</div>
  <div class="card">
    <span><strong>Forma de pagamento:</strong> ${order.payment_method}</span>
    ${order.paid_at ? ` &nbsp;·&nbsp; <strong>Data:</strong> ${new Date(order.paid_at).toLocaleDateString('pt-BR')}` : ''}
  </div>
</section>` : ''}

<!-- PIX & bank info -->
${pixBlock}

${attachments.length > 0 ? `
<section style="page-break-before: always; break-before: page; page-break-inside: auto; break-inside: auto;">
  <div class="section-title">Fotos do Atendimento (${attachments.length})</div>
  ${photosHtml}
</section>` : ''}

<!-- Footer -->
<div class="footer">
  ${footerText ? `<p style="margin-bottom:4px;">${footerText.replace(/</g,'&lt;')}</p>` : ''}
  <div style="display:flex;justify-content:space-between;margin-top:6px;">
    <span>Gerado em ${new Date().toLocaleString('pt-BR')}</span>
    <span>OS #${String(order.order_number ?? 0).padStart(4, '0')} · ${selectedCustomer?.name ?? ''}</span>
  </div>
</div>
</body>
</html>`;

    const cleanCustomerName = (selectedCustomer?.name ?? '').replace(/[/\\?%*:|"<>]/g, '').trim();
    printHtml(html, `${String(order.order_number ?? 0).padStart(4, '0')} ${cleanCustomerName}.pdf`);
  }


  const filteredStock = stockSearch.trim()
    ? stockProducts.filter(p => p.name.toLowerCase().includes(stockSearch.toLowerCase()))
    : stockProducts;

  const filteredServices = stockSearch.trim()
    ? stockServices.filter(s => s.name.toLowerCase().includes(stockSearch.toLowerCase()) || s.category.toLowerCase().includes(stockSearch.toLowerCase()))
    : stockServices;

  const filteredCustomers = customerSearch
    ? customers.filter(c => 
        (c.name || '').toLowerCase().includes(customerSearch.toLowerCase()) || 
        (c.city || '').toLowerCase().includes(customerSearch.toLowerCase()) ||
        (c.phone || '').includes(customerSearch)
      )
    : customers.slice(0, 10);

  const isAwaitingReview = order.status === 'Aguardando Conferência';
  const isConcluida = order.status === 'Concluída';
  const isCanceled = order.status === 'Cancelada';
  const isPaid = order.status_financeiro === 'pago' || Boolean(order.paid_at);
  const isReadOnly = isConcluida || isCanceled;
  const financials = calculateOrderFinancials(parts, order.labor_cost, false);
  const isIncompleteConcluded =
    isConcluida &&
    !isPaid &&
    ((financials.grandTotal === 0 && !order.warranty_type) || !(order.diagnosis ?? '').trim());
  const unpaidBoletosCount = orderBoletos.filter(b => b.status !== 'pago').length;

  function openReopenModal(mode: 'reopen' | 'reverse_payment') {
    setReopenReason('');
    setReopenConfirmChecked(false);
    setReopenModalMode(mode);
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full">
        <Loader2 size={28} className="text-amber-500 animate-spin" />
      </div>
    );
  }

  return (
    <div className={`flex flex-col h-full transition-colors duration-300 ${isCanceled ? 'bg-red-50/20' : 'bg-slate-50'}`}>
      {/* Header */}
      <div className="bg-white border-b border-slate-200 px-4 sm:px-6 py-4">
        <div className="flex items-center gap-3 mb-4">
          <button className="lg:hidden text-slate-500" onClick={onMenuClick}>
            <svg width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
              <line x1="3" y1="6" x2="21" y2="6" /><line x1="3" y1="12" x2="21" y2="12" /><line x1="3" y1="18" x2="21" y2="18" />
            </svg>
          </button>
          <button onClick={onBack} className="p-1.5 rounded-lg hover:bg-slate-100 transition-colors text-slate-600">
            <ArrowLeft size={20} />
          </button>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-lg font-bold text-slate-800">
                {isNew ? 'Nova OS' : `OS #${String(order.order_number ?? 0).padStart(4, '0')}`}
              </h1>
              {!isNew && isAwaitingReview && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-indigo-100 text-indigo-700 border border-indigo-200">
                  <ClipboardCheck size={12} />
                  Aguardando Conferência
                </span>
              )}
              {!isNew && isConcluida && isPaid && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-100 text-emerald-700 border border-emerald-200">
                  <CheckCircle2 size={12} />
                  Paga no Financeiro
                </span>
              )}
            </div>
            {selectedCustomer && (
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 truncate">
                <p className="text-sm text-slate-500 truncate">{selectedCustomer.name} · {selectedCustomer.city}</p>
                {(order.equip_model || order.equip_serial) && (
                  <span className="text-sm font-semibold text-amber-600 truncate">
                    {order.equip_model}{order.equip_model && order.equip_serial ? ' · ' : ''}{order.equip_serial && <span className="font-mono">{order.equip_serial}</span>}
                  </span>
                )}
              </div>
            )}
          </div>
          <div className="flex items-center gap-2 flex-wrap justify-end">
            {!isNew && (
              <button
                onClick={exportPDF}
                title="Exportar PDF"
                className="flex items-center gap-1.5 border border-slate-200 hover:bg-slate-50 text-slate-600 px-3 py-2 rounded-lg text-sm font-medium transition-colors"
              >
                <Download size={14} />
                <span className="hidden sm:inline">PDF</span>
              </button>
            )}
            {!isNew && isAwaitingReview && (
              <button
                onClick={finalizeOS}
                disabled={finalizing}
                className="flex items-center gap-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white px-3 py-2 rounded-lg text-sm font-semibold transition-colors"
              >
                {finalizing ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
                <span className="hidden sm:inline">Concluir → Financeiro</span>
              </button>
            )}
            {!isNew && isConcluida && isAdmin && !isPaid && (
              <button
                onClick={() => openReopenModal('reopen')}
                className="flex items-center gap-1.5 bg-indigo-600 hover:bg-indigo-700 text-white px-3 py-2 rounded-lg text-sm font-semibold transition-colors shadow-sm"
              >
                <RotateCcw size={14} />
                <span>Reabrir OS</span>
              </button>
            )}
            {!isNew && isConcluida && isAdmin && isPaid && (
              <button
                onClick={() => openReopenModal('reverse_payment')}
                className="flex items-center gap-1.5 bg-amber-600 hover:bg-amber-700 text-white px-3 py-2 rounded-lg text-sm font-semibold transition-colors shadow-sm"
              >
                <ShieldAlert size={14} />
                <span className="hidden sm:inline">Estornar e Reabrir</span>
              </button>
            )}
            {!isReadOnly && (
              <button
                onClick={save}
                disabled={saving}
                className="flex items-center gap-1.5 bg-amber-500 hover:bg-amber-600 disabled:opacity-50 text-white px-3 py-2 rounded-lg text-sm font-medium transition-colors"
              >
                {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
                Salvar
              </button>
            )}
          </div>
        </div>

        {/* Tabs */}
        <div className="flex gap-1 overflow-x-auto scrollbar-hide">
          {([
            { id: 'details', label: 'Detalhes', icon: FileText },
            { id: 'parts',   label: 'Peças',    icon: Package },
            { id: 'pdv',     label: 'Acerto Financeiro',       icon: CreditCard },
            { id: 'history', label: 'Histórico', icon: History },
          ] as const).map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              onClick={() => setTab(id)}
              className={`flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium transition-colors flex-shrink-0 ${tab === id ? 'bg-amber-500 text-white' : 'text-slate-600 hover:bg-slate-100'}`}
            >
              <Icon size={14} />
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-4">
        {feedbackBanner && (
          <div className={`max-w-2xl mb-4 rounded-xl p-3.5 border flex items-start justify-between gap-3 text-sm ${
            feedbackBanner.type === 'warning'
              ? 'bg-amber-50 border-amber-300 text-amber-900'
              : 'bg-emerald-50 border-emerald-300 text-emerald-900'
          }`}>
            <div className="flex items-start gap-2.5">
              {feedbackBanner.type === 'warning'
                ? <AlertCircle size={18} className="text-amber-600 flex-shrink-0 mt-0.5" />
                : <CheckCircle2 size={18} className="text-emerald-600 flex-shrink-0 mt-0.5" />}
              <p className="font-medium leading-snug">{feedbackBanner.message}</p>
            </div>
            <button
              onClick={() => setFeedbackBanner(null)}
              className="p-1 rounded-lg hover:bg-black/5 flex-shrink-0"
              aria-label="Fechar aviso"
            >
              <X size={15} />
            </button>
          </div>
        )}

        {isAwaitingReview && (
          <div className="max-w-2xl mb-4 bg-indigo-50 border border-indigo-200 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-sm">
            <div className="flex items-start gap-3 text-indigo-900">
              <ClipboardCheck size={20} className="text-indigo-600 flex-shrink-0 mt-0.5" />
              <div>
                <p className="font-bold text-sm">Aguardando Conferência Administrativa</p>
                <p className="text-xs text-indigo-700 mt-0.5">
                  Revise o diagnóstico, lance peças de estoque e valores de manutenção na aba <strong>Peças</strong> e clique em concluir para liberar ao Financeiro.
                </p>
              </div>
            </div>
            <button
              onClick={finalizeOS}
              disabled={finalizing}
              className="flex items-center justify-center gap-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white px-4 py-2 rounded-xl text-xs font-bold transition-colors flex-shrink-0"
            >
              {finalizing ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
              Concluir e Enviar ao Financeiro
            </button>
          </div>
        )}

        {isIncompleteConcluded && (
          <div className="max-w-2xl mb-4 bg-red-50 border border-red-200 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-sm">
            <div className="flex items-start gap-3 text-red-900">
              <AlertCircle size={20} className="text-red-600 flex-shrink-0 mt-0.5" />
              <div>
                <p className="font-bold text-sm">OS encerrada sem valores ou sem diagnóstico completo</p>
                <p className="text-xs text-red-700 mt-0.5">
                  Reabra esta OS para lançar peças, mão de obra e diagnóstico antes de faturar no módulo Financeiro.
                </p>
              </div>
            </div>
            {isAdmin && (
              <button
                onClick={() => openReopenModal('reopen')}
                className="flex items-center justify-center gap-1.5 bg-red-600 hover:bg-red-700 text-white px-4 py-2 rounded-xl text-xs font-bold transition-colors flex-shrink-0"
              >
                <RotateCcw size={14} />
                Reabrir para Ajustar
              </button>
            )}
          </div>
        )}

        {isConcluida && isPaid && (
          <div className="max-w-2xl mb-4 bg-emerald-50 border border-emerald-200 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-3 text-emerald-900">
              <ShieldAlert size={20} className="text-emerald-600 flex-shrink-0 mt-0.5" />
              <div>
                <p className="font-bold text-sm">OS Quitada no Financeiro — Edição de valores bloqueada</p>
                <p className="text-xs text-emerald-700 mt-0.5">
                  Pagamento registrado em {formatDateTime(order.paid_at ?? null)}{order.payment_method ? ` (${order.payment_method})` : ''}. Para alterar peças ou valores, estorne o pagamento e reabra a OS.
                </p>
              </div>
            </div>
            {isAdmin && (
              <button
                onClick={() => openReopenModal('reverse_payment')}
                className="flex items-center justify-center gap-1.5 bg-amber-600 hover:bg-amber-700 text-white px-3.5 py-2 rounded-xl text-xs font-bold transition-colors flex-shrink-0"
              >
                <RotateCcw size={14} />
                Estornar e Reabrir
              </button>
            )}
          </div>
        )}

        {isCanceled && (
          <div className="max-w-2xl mx-auto mb-4 bg-red-600 text-white font-extrabold text-center py-3.5 px-4 rounded-2xl shadow-lg flex items-center justify-center gap-2 uppercase tracking-widest text-xs border border-red-700 animate-pulse">
            <AlertCircle size={16} />
            Ordem de Serviço Cancelada
          </div>
        )}
        {/* DETALHES TAB */}
        {tab === 'details' && (
          <div className={`space-y-4 max-w-2xl ${isCanceled ? 'bg-red-50/50 p-4 rounded-2xl border-2 border-red-400/40 shadow-inner' : ''}`}>
            {/* Customer */}
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              <h3 className="text-sm font-semibold text-slate-700 mb-3">Cliente</h3>
              {selectedCustomer ? (
                <div className="flex items-center justify-between">
                  <div>
                    <p className="font-bold text-lg text-slate-800">{selectedCustomer.name}</p>
                    {(order.equip_model || order.equip_serial) && (
                      <p className="text-base font-semibold text-amber-600 mt-0.5">
                        {order.equip_model}
                        {order.equip_model && order.equip_serial && <span className="mx-1.5 text-amber-300">·</span>}
                        {order.equip_serial && <span className="font-mono">{order.equip_serial}</span>}
                      </p>
                    )}
                    <p className="text-sm text-slate-500 mt-0.5">{selectedCustomer.city} · {selectedCustomer.phone}</p>
                  </div>
                  <div className="flex gap-2">
                    <button onClick={() => onSelectCustomer(selectedCustomer.id)} className="text-xs text-amber-600 hover:underline">Ver perfil</button>
                    {!isReadOnly && (
                      <button onClick={() => { setSelectedCustomer(null); setOrder(o => ({ ...o, customer_id: '' })); }} className="text-xs text-slate-400 hover:text-red-500">Remover</button>
                    )}
                  </div>
                </div>
              ) : (
                <div className="relative">
                  <input
                    type="text"
                    placeholder="Buscar cliente..."
                    value={customerSearch}
                    onChange={e => { setCustomerSearch(e.target.value); setShowCustomerDropdown(true); }}
                    onFocus={() => setShowCustomerDropdown(true)}
                    className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/30 focus:border-amber-400"
                  />
                  {showCustomerDropdown && filteredCustomers.length > 0 && (
                    <div className="absolute z-10 w-full mt-1 bg-white border border-slate-200 rounded-lg shadow-lg max-h-48 overflow-y-auto">
                      {filteredCustomers.map(c => (
                        <button
                          key={c.id}
                          onClick={() => { setSelectedCustomer(c); setOrder(o => ({ ...o, customer_id: c.id })); setCustomerSearch(''); setShowCustomerDropdown(false); }}
                          className="w-full text-left px-3 py-2 hover:bg-amber-50 text-sm"
                        >
                          <span className="font-medium">{c.name}</span>
                          <span className="text-slate-400 text-xs ml-2">{c.city}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Order details */}
            <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-3">
              <h3 className="text-sm font-semibold text-slate-700">Dados da OS</h3>
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="text-xs text-slate-500 font-medium block mb-1">Tipo de Visita</label>
                  <select
                    disabled={isReadOnly}
                    value={order.visit_type ?? 'Corretiva'}
                    onChange={e => setOrder(o => ({ ...o, visit_type: e.target.value }))}
                    className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/30 disabled:bg-slate-50 disabled:text-slate-400"
                  >
                    {VISIT_TYPES.map(v => <option key={v}>{v}</option>)}
                  </select>
                </div>
                <div>
                  <label className="text-xs text-slate-500 font-medium block mb-1">Garantia / Reprocesso</label>
                  <select
                    disabled={isReadOnly}
                    value={order.warranty_type ?? ''}
                    onChange={e => setOrder(o => ({ ...o, warranty_type: e.target.value || null }))}
                    className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/30 disabled:bg-slate-50 disabled:text-slate-400"
                  >
                    <option value="">Normal (Nenhum)</option>
                    <option value="Garantia Memo">Garantia Memo</option>
                    <option value="Reprocesso Metalfrio">Reprocesso Metalfrio</option>
                  </select>
                </div>
                <div>
                  <label className="text-xs text-slate-500 font-medium block mb-1">Prioridade</label>
                  <select
                    disabled={isReadOnly}
                    value={order.priority ?? 'Média'}
                    onChange={e => setOrder(o => ({ ...o, priority: e.target.value }))}
                    className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/30 disabled:bg-slate-50 disabled:text-slate-400"
                  >
                    {PRIORITIES.map(p => <option key={p}>{p}</option>)}
                  </select>
                </div>
              </div>
              <div>
                <label className="text-xs text-slate-500 font-medium block mb-1">Status</label>
                <select
                  disabled={isReadOnly}
                  value={order.status ?? 'Triagem'}
                  onChange={e => setOrder(o => ({ ...o, status: e.target.value }))}
                  className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/30 disabled:bg-slate-50 disabled:text-slate-400"
                >
                  {STATUSES.map(s => (
                    <option
                      key={s}
                      value={s}
                      disabled={!isReadOnly && (s === 'Concluída' || s === 'Cancelada') && order.status !== s}
                    >
                      {s}{!isReadOnly && (s === 'Concluída' || s === 'Cancelada') && order.status !== s ? ' (use a aba Acerto Financeiro)' : ''}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="text-xs text-slate-500 font-medium block mb-1">Técnico Responsável</label>
                <select
                  disabled={isReadOnly}
                  value={order.technician_id ?? ''}
                  onChange={e => setOrder(o => ({ ...o, technician_id: e.target.value || null }))}
                  className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/30 disabled:bg-slate-50 disabled:text-slate-400"
                >
                  <option value="">— Não atribuído —</option>
                  {technicians.map(t => <option key={t.id} value={t.id}>{t.full_name}</option>)}
                </select>
              </div>
              <div className="flex items-center gap-2 mt-2">
                <input
                  type="checkbox"
                  id="is_rework"
                  disabled={isReadOnly}
                  checked={order.is_rework ?? false}
                  onChange={e => setOrder(o => ({ ...o, is_rework: e.target.checked }))}
                  className="w-4 h-4 text-amber-600 border-slate-300 rounded focus:ring-amber-500"
                />
                <label htmlFor="is_rework" className="text-sm text-slate-700 font-medium cursor-pointer">
                  Este serviço é um retrabalho?
                </label>
              </div>
              <div>
                <label className="text-xs text-slate-500 font-medium block mb-1">Diagnóstico / Descrição</label>
                <textarea
                  disabled={isReadOnly}
                  rows={4}
                  value={order.diagnosis ?? ''}
                  onChange={e => setOrder(o => ({ ...o, diagnosis: e.target.value }))}
                  placeholder="Descreva o problema e o diagnóstico..."
                  className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/30 disabled:bg-slate-50 disabled:text-slate-400 resize-none"
                />
              </div>
            </div>

            {/* Equipment Identification */}
            <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-slate-700 flex items-center gap-2">
                  <span className="inline-flex items-center justify-center w-5 h-5 rounded bg-amber-100 text-amber-600">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 7V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v2"/></svg>
                  </span>
                  Identificação do Equipamento
                </h3>
                {!isNew && (order.equipment_id || order.equip_serial) && (
                  <button
                    type="button"
                    onClick={handleOpenQRModal}
                    className="flex items-center gap-1.5 bg-amber-50 hover:bg-amber-100 text-amber-700 px-2.5 py-1 rounded-lg text-xs font-semibold transition-colors border border-amber-200"
                  >
                    <QrCode size={13} />
                    Imprimir QR Code / CPF
                  </button>
                )}
              </div>

              {/* Seletor de Máquinas Cadastradas do Cliente (evita duplicação) */}
              {!isReadOnly && order.customer_id && (customerEquipments.length > 0 || loadingCustomerEquips) && (
                <div className="bg-amber-50/70 border border-amber-200 rounded-xl p-3 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <label className="text-xs font-bold text-amber-800 uppercase tracking-wider">
                      Máquinas Cadastradas deste Cliente ({customerEquipments.length})
                    </label>
                    {order.equipment_id && (
                      <span className="inline-flex items-center gap-1 text-[11px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-200 px-2 py-0.5 rounded-full">
                        <CheckCircle2 size={11} />
                        Vinculada à ficha #{order.equipment_id.slice(0, 8).toUpperCase()}
                      </span>
                    )}
                  </div>
                  <select
                    value={order.equipment_id ?? (isRegisteringNewEquip ? '__NEW__' : '')}
                    onChange={e => {
                      const val = e.target.value;
                      if (val === '__NEW__') {
                        setIsRegisteringNewEquip(true);
                        setOrder(o => ({
                          ...o,
                          equipment_id: null,
                          equip_type: '',
                          equip_brand: '',
                          equip_model: '',
                          equip_serial: '',
                          equip_gas: '',
                          equip_voltage: '',
                        }));
                        return;
                      }
                      if (!val) {
                        setIsRegisteringNewEquip(false);
                        setOrder(o => ({ ...o, equipment_id: null }));
                        return;
                      }
                      const chosen = customerEquipments.find(eq => eq.id === val);
                      if (chosen) applyExistingEquipment(chosen);
                    }}
                    className="w-full bg-white border border-amber-300 rounded-lg px-3 py-2 text-sm text-slate-800 font-medium focus:outline-none focus:ring-2 focus:ring-amber-500/30"
                  >
                    <option value="">— Selecione uma máquina já cadastrada (recomendado) —</option>
                    {customerEquipments.map(eq => (
                      <option key={eq.id} value={eq.id}>
                        {buildEquipmentDisplayLabel(eq)}
                      </option>
                    ))}
                    <option value="__NEW__">+ Cadastrar nova máquina para este cliente</option>
                  </select>
                  {!order.equipment_id && !isRegisteringNewEquip && (
                    <p className="text-[11px] text-amber-700">
                      Selecione a máquina acima para vincular ao histórico existente sem duplicar cadastro.
                    </p>
                  )}
                </div>
              )}

              {/* Search Bar for Machine Autofill */}
              {isNew && !isReadOnly && (
                <div className="relative">
                  <label className="text-xs font-bold text-amber-600 block mb-1 uppercase tracking-wider">
                    Buscar Máquina Cadastrada (Série ou CPF)
                  </label>
                  <div className="relative">
                    <input
                      type="text"
                      value={equipSearchQuery}
                      onChange={e => searchEquipments(e.target.value)}
                      placeholder="Digite o Nº de Série ou os 8 dígitos do CPF da Máquina..."
                      className="w-full border border-amber-200 focus:border-amber-500 rounded-lg pl-9 pr-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/30"
                    />
                    <Search size={14} className="absolute left-3 top-3 text-slate-400" />
                    {searchingEquip && (
                      <div className="absolute right-3 top-2.5">
                        <div className="w-4 h-4 border-2 border-amber-500 border-t-transparent rounded-full animate-spin" />
                      </div>
                    )}
                  </div>

                  {/* Suggestions List */}
                  {foundEquipments.length > 0 && (
                    <div className="absolute left-0 right-0 top-full mt-1 bg-white border border-slate-200 rounded-xl shadow-xl z-20 overflow-hidden divide-y divide-slate-100 max-h-60 overflow-y-auto">
                      {foundEquipments.map((eq) => (
                        <button
                          key={eq.id}
                          type="button"
                          onClick={() => {
                            setOrder(o => ({
                              ...o,
                              equipment_id: eq.id,
                              equip_type: eq.equip_type,
                              equip_brand: eq.equip_brand,
                              equip_model: eq.equip_model,
                              equip_serial: eq.equip_serial,
                              equip_gas: eq.equip_gas,
                              equip_voltage: eq.equip_voltage,
                            }));
                            setEquipSearchQuery('');
                            setFoundEquipments([]);
                          }}
                          className="w-full text-left p-3 hover:bg-slate-50 transition-colors flex items-center justify-between gap-4"
                        >
                          <div>
                            <p className="font-bold text-slate-800 text-xs leading-none uppercase">
                              {eq.equip_brand} {eq.equip_model} ({eq.equip_type})
                            </p>
                            <p className="text-[10px] text-slate-400 mt-1 font-semibold">
                              S/N: {eq.equip_serial || '—'} | CPF: {eq.id.substring(0, 8).toUpperCase()}
                            </p>
                          </div>
                          <span className="text-[9px] bg-amber-100 text-amber-800 font-extrabold px-2 py-0.5 rounded uppercase flex-shrink-0">
                            Selecionar
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-xs text-slate-500 font-medium block mb-1">Tipo de Equipamento</label>
                  <select
                    disabled={isReadOnly}
                    value={order.equip_type ?? ''}
                    onChange={e => setOrder(o => ({ ...o, equip_type: e.target.value }))}
                    className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/30 disabled:bg-slate-50 disabled:text-slate-400"
                  >
                    <option value="">— Selecione —</option>
                    <option>Chopeira Elétrica</option>
                    <option>Chopeira Gelo</option>
                    <option>Pré Resfriador</option>
                    <option>Torre</option>
                    <option>Freezer Comercial</option>
                    <option>Câmara Fria</option>
                    <option>Balcão Refrigerado</option>
                    <option>Bebedouro</option>
                    <option>Ar Condicionado</option>
                    <option>Outro</option>
                  </select>
                </div>
                <div>
                  <label className="text-xs text-slate-500 font-medium block mb-1">Gás Refrigerante</label>
                  <select
                    disabled={isReadOnly}
                    value={order.equip_gas ?? ''}
                    onChange={e => setOrder(o => ({ ...o, equip_gas: e.target.value }))}
                    className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/30 disabled:bg-slate-50 disabled:text-slate-400"
                  >
                    <option value="">— Selecione —</option>
                    <option>R134a</option>
                    <option>R404A</option>
                    <option>R290</option>
                    <option>R22</option>
                    <option>R410A</option>
                    <option>R600a</option>
                    <option>R507</option>
                    <option>Não se aplica</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-xs text-slate-500 font-medium block mb-1">Marca</label>
                  <input
                    type="text"
                    disabled={isReadOnly}
                    value={order.equip_brand ?? ''}
                    onChange={e => setOrder(o => ({ ...o, equip_brand: e.target.value }))}
                    placeholder="Ex: Memo, Gelopar, Metalfrio"
                    className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/30 disabled:bg-slate-50 disabled:text-slate-400"
                  />
                </div>
                <div>
                  <label className="text-xs text-slate-500 font-medium block mb-1">Modelo</label>
                  <input
                    type="text"
                    disabled={isReadOnly}
                    value={order.equip_model ?? ''}
                    onChange={e => setOrder(o => ({ ...o, equip_model: e.target.value }))}
                    placeholder="Ex: Slim 50L, Premium Plus"
                    className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/30 disabled:bg-slate-50 disabled:text-slate-400"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-xs text-slate-500 font-medium block mb-1">Nº de Série / Patrimônio</label>
                  <input
                    type="text"
                    disabled={isReadOnly}
                    value={order.equip_serial ?? ''}
                    onChange={e => setOrder(o => ({ ...o, equip_serial: e.target.value }))}
                    placeholder="Ex: SN-20240512-001"
                    className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/30 disabled:bg-slate-50 disabled:text-slate-400 font-mono"
                  />
                </div>
                <div>
                  <label className="text-xs text-slate-500 font-medium block mb-1">Voltagem</label>
                  <div className="flex items-center gap-3 mt-2">
                    {['110V', '220V', '380V Trifásico'].map(v => (
                      <label key={v} className={`flex items-center gap-1.5 cursor-pointer text-sm ${isReadOnly ? 'opacity-50 cursor-not-allowed' : ''}`}>
                        <input
                          type="radio"
                          name="equip_voltage"
                          value={v}
                          disabled={isReadOnly}
                          checked={order.equip_voltage === v}
                          onChange={() => setOrder(o => ({ ...o, equip_voltage: v }))}
                          className="accent-amber-500"
                        />
                        <span className="text-slate-700 text-xs font-medium">{v}</span>
                      </label>
                    ))}
                  </div>
                </div>
              </div>

              <div>
                <label className="text-xs text-slate-500 font-medium block mb-1">Acessórios Inclusos e Conexões</label>
                <textarea
                  disabled={isReadOnly}
                  rows={2}
                  value={order.equip_accessories ?? ''}
                  onChange={e => setOrder(o => ({ ...o, equip_accessories: e.target.value }))}
                  placeholder="Ex: 2 torneiras tipo Italiana, 1 válvula extratora tipo A, mangueiras atóxicas, cilindro CO2 4kg vazio..."
                  className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/30 disabled:bg-slate-50 disabled:text-slate-400 resize-none"
                />
              </div>

              <div>
                <label className="text-xs text-slate-500 font-medium block mb-1">Estado Geral de Conservação</label>
                <textarea
                  disabled={isReadOnly}
                  rows={2}
                  value={order.equip_condition ?? ''}
                  onChange={e => setOrder(o => ({ ...o, equip_condition: e.target.value }))}
                  placeholder="Ex: Carenagem de inox com riscos superficiais, bandeja de gotejamento trincada, pontos de oxidação no compressor..."
                  className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/30 disabled:bg-slate-50 disabled:text-slate-400 resize-none"
                />
              </div>
            </div>

            {/* Photos */}
            {!isNew && (
              <div className="bg-white rounded-xl border border-slate-200 p-4">
                <div className="flex items-center justify-between mb-3">
                  <h3 className="text-sm font-semibold text-slate-700">
                    Fotos do Atendimento
                    <span className="ml-2 text-xs font-normal text-slate-400">{attachments.length}</span>
                  </h3>
                  <button
                    onClick={() => fileInputRef.current?.click()}
                    disabled={uploadingPhoto}
                    className="flex items-center gap-1.5 text-xs font-medium text-amber-600 hover:text-amber-700 disabled:opacity-50"
                  >
                    {uploadingPhoto ? <Loader2 size={13} className="animate-spin" /> : <Camera size={13} />}
                    {uploadingPhoto ? 'Enviando...' : 'Adicionar foto'}
                  </button>
                  <input ref={fileInputRef} type="file" accept="image/*" multiple className="hidden" onChange={handlePhotoUpload} />
                </div>

                {attachments.length === 0 && !uploadingPhoto && (
                  <button
                    onClick={() => fileInputRef.current?.click()}
                    className="w-full h-24 border-2 border-dashed border-slate-200 rounded-xl flex flex-col items-center justify-center gap-1.5 text-slate-400 hover:border-amber-300 hover:text-amber-500 hover:bg-amber-50/50 transition-colors"
                  >
                    <Camera size={20} />
                    <span className="text-xs">Clique para adicionar fotos</span>
                  </button>
                )}

                {(attachments.length > 0 || uploadingPhoto) && (
                  <div className="grid grid-cols-3 gap-2">
                    {attachments.map((att, idx) => (
                      <div key={att.id} className="relative group aspect-square rounded-lg overflow-hidden border border-slate-200 bg-slate-100">
                        <img
                          src={att.photo_url}
                          alt="Foto do atendimento"
                          className="w-full h-full object-cover cursor-zoom-in"
                          onClick={() => setLightboxUrl(att.photo_url)}
                        />
                        <div className="absolute inset-0 bg-black/0 group-hover:bg-black/40 transition-colors flex items-center justify-center gap-2">
                          <button
                            onClick={() => handleDownloadPhoto(att.photo_url, idx)}
                            title="Baixar Foto"
                            className="opacity-0 group-hover:opacity-100 transition-opacity bg-amber-500 text-white rounded-full p-1.5 shadow hover:bg-amber-600"
                          >
                            <Download size={12} />
                          </button>
                          <button
                            onClick={() => deleteAttachment(att)}
                            disabled={deletingPhoto === att.id}
                            title="Excluir Foto"
                            className="opacity-0 group-hover:opacity-100 transition-opacity bg-red-500 text-white rounded-full p-1.5 shadow hover:bg-red-600 disabled:opacity-50"
                          >
                            {deletingPhoto === att.id ? <Loader2 size={12} className="animate-spin" /> : <X size={12} />}
                          </button>
                        </div>
                      </div>
                    ))}
                    {uploadingPhoto && (
                      <div className="aspect-square rounded-lg border-2 border-dashed border-amber-300 bg-amber-50 flex items-center justify-center">
                        <Loader2 size={20} className="text-amber-500 animate-spin" />
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

          </div>
        )}

        {/* PEÇAS TAB */}
        {tab === 'parts' && (
          <div className="space-y-4 max-w-2xl">

            {/* Add from stock */}
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              <h3 className="text-sm font-semibold text-slate-700 mb-3">Adicionar do Estoque</h3>

              {/* Tabs: Peças / Serviços */}
              <div className="flex gap-1 p-1 bg-slate-100 rounded-lg mb-3 w-fit">
                <button
                  onClick={() => setStockTab('parts')}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition-colors ${stockTab === 'parts' ? 'bg-white text-slate-800 shadow-sm' : 'text-slate-500 hover:text-slate-700'}`}
                >
                  <Package size={13} />
                  Peças ({stockProducts.length})
                </button>
                <button
                  onClick={() => setStockTab('services')}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition-colors ${stockTab === 'services' ? 'bg-white text-slate-800 shadow-sm' : 'text-slate-500 hover:text-slate-700'}`}
                >
                  <Wrench size={13} />
                  Serviços ({stockServices.length})
                </button>
              </div>

              {/* Search */}
              <div className="relative mb-3">
                <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  placeholder={stockTab === 'parts' ? 'Pesquisar peça...' : 'Pesquisar serviço...'}
                  value={stockSearch}
                  onChange={e => setStockSearch(e.target.value)}
                  className="w-full pl-8 pr-4 py-1.5 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/30 focus:border-amber-400"
                />
              </div>

              {/* Peças list */}
              {stockTab === 'parts' && (
                <div className="grid grid-cols-1 gap-2 max-h-52 overflow-y-auto">
                  {filteredStock.length === 0 ? (
                    <p className="text-sm text-slate-400 py-2 text-center">
                      {stockProducts.length === 0 ? 'Nenhum produto cadastrado no estoque.' : `Nenhum resultado para "${stockSearch}"`}
                    </p>
                  ) : (
                    filteredStock.map(prod => (
                      <div key={prod.id} className="flex items-center justify-between border border-slate-100 rounded-lg px-3 py-2">
                        <div>
                          <p className="text-sm font-medium text-slate-700">{prod.name}</p>
                          <p className="text-xs text-slate-400">Estoque: {prod.stock_quantity} · R$ {prod.unit_price.toFixed(2)}</p>
                        </div>
                        <button
                          disabled={isReadOnly}
                          onClick={() => addStockPart(prod)}
                          className="p-1.5 bg-amber-50 hover:bg-amber-100 text-amber-600 rounded-lg transition-colors disabled:opacity-40"
                        >
                          <Plus size={16} />
                        </button>
                      </div>
                    ))
                  )}
                </div>
              )}

              {/* Serviços list */}
              {stockTab === 'services' && (
                <div className="grid grid-cols-1 gap-2 max-h-52 overflow-y-auto">
                  {filteredServices.length === 0 ? (
                    <p className="text-sm text-slate-400 py-2 text-center">
                      {stockServices.length === 0 ? 'Nenhum serviço cadastrado.' : `Nenhum resultado para "${stockSearch}"`}
                    </p>
                  ) : (
                    filteredServices.map(svc => (
                      <div key={svc.id} className="flex items-center justify-between border border-slate-100 rounded-lg px-3 py-2">
                        <div>
                          <p className="text-sm font-medium text-slate-700">{svc.name}</p>
                          <p className="text-xs text-slate-400">
                            {svc.category}
                            {svc.estimated_time ? ` · ${svc.estimated_time}` : ''}
                            {' · '}R$ {svc.price.toFixed(2)}
                          </p>
                        </div>
                        <button
                          disabled={isReadOnly}
                          onClick={() => addStockService(svc)}
                          className="p-1.5 bg-blue-50 hover:bg-blue-100 text-blue-600 rounded-lg transition-colors disabled:opacity-40"
                        >
                          <Plus size={16} />
                        </button>
                      </div>
                    ))
                  )}
                </div>
              )}

              {!isReadOnly && (
                <button
                  onClick={addManualPart}
                  className="mt-3 flex items-center gap-1.5 text-sm text-slate-600 hover:text-amber-600 transition-colors"
                >
                  <Plus size={14} />
                  Adicionar item manual
                </button>
              )}
            </div>

            {/* Parts list */}
            {parts.length > 0 && (
              <div className="bg-white rounded-xl border border-slate-200 p-4">
                <div className="flex items-center justify-between mb-3">
                  <h3 className="text-sm font-semibold text-slate-700">Peças da OS</h3>
                  <span className="text-xs text-slate-400">{parts.length} {parts.length === 1 ? 'item' : 'itens'}</span>
                </div>
                {/* Column headers */}
                <div className="grid grid-cols-12 gap-2 mb-1 px-0.5">
                  <span className="col-span-5 text-xs text-slate-400 font-medium">Descrição</span>
                  <span className="col-span-2 text-xs text-slate-400 font-medium">Qtd</span>
                  <span className="col-span-3 text-xs text-slate-400 font-medium">Preço unit.</span>
                  <span className="col-span-2 text-xs text-slate-400 font-medium text-right">Subtotal</span>
                </div>
                <div className="space-y-2">
                  {parts.map((part, idx) => (
                    <div key={idx} className="grid grid-cols-12 gap-2 items-center group">
                      <div className="col-span-5">
                        <input
                          type="text"
                          disabled={isReadOnly}
                          value={part.part_name}
                          onChange={e => updatePart(idx, 'part_name', e.target.value)}
                          placeholder="Nome da peça"
                          className="w-full border border-slate-200 rounded-lg px-2 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-amber-500/30 disabled:bg-slate-50"
                        />
                      </div>
                      <div className="col-span-2">
                        <input
                          type="number"
                          disabled={isReadOnly}
                          min={0}
                          step="any"
                          value={part.quantity}
                          onChange={e => updatePart(idx, 'quantity', parseFloat(e.target.value) || 0)}
                          className="w-full border border-slate-200 rounded-lg px-2 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-amber-500/30 disabled:bg-slate-50"
                        />
                      </div>
                      <div className="col-span-3">
                        <input
                          type="number"
                          disabled={isReadOnly}
                          min={0}
                          step={0.01}
                          value={part.unit_price}
                          onChange={e => updatePart(idx, 'unit_price', parseFloat(e.target.value) || 0)}
                          className="w-full border border-slate-200 rounded-lg px-2 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-amber-500/30 disabled:bg-slate-50"
                        />
                      </div>
                      <div className="col-span-2 flex items-center justify-end gap-1">
                        <span className="text-xs font-medium text-slate-600 group-hover:hidden">
                          R$ {(part.quantity * part.unit_price).toFixed(2)}
                        </span>
                        {!isReadOnly && (
                          <button onClick={() => removePart(idx)} className="hidden group-hover:flex p-1 text-slate-300 hover:text-red-500 transition-colors">
                            <Trash2 size={14} />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
                <div className="flex justify-between text-sm font-semibold text-slate-700 pt-3 mt-2 border-t border-slate-100">
                  <span>Total itens ({parts.length})</span>
                  <span className="text-green-600">
                    R$ {parts.reduce((s, p) => s + p.quantity * p.unit_price, 0).toFixed(2)}
                  </span>
                </div>
              </div>
            )}
          </div>
        )}

        {/* PDV TAB */}
        {tab === 'pdv' && (
          <div className="space-y-4 max-w-2xl">
            <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-3">
              <h3 className="text-sm font-semibold text-slate-700">Faturamento</h3>
              <div className="space-y-2">
                <div className="flex justify-between text-sm">
                  <span className="text-slate-500">Peças</span>
                  <span className="font-medium">R$ {parts.filter(p => p.product_id).reduce((s, p) => s + p.quantity * p.unit_price, 0).toFixed(2)}</span>
                </div>
                <div className="flex justify-between text-sm">
                  <span className="text-slate-500">Serviços</span>
                  <span className="font-medium">R$ {parts.filter(p => !p.product_id).reduce((s, p) => s + p.quantity * p.unit_price, 0).toFixed(2)}</span>
                </div>
                <div className="flex justify-between text-base font-bold border-t border-slate-200 pt-2">
                  <span className="text-slate-800">Total</span>
                  <span className="text-green-600">R$ {parts.reduce((s, p) => s + p.quantity * p.unit_price, 0).toFixed(2)}</span>
                </div>
              </div>
            </div>

            <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-3">
              <h3 className="text-sm font-semibold text-slate-700">Forma de Pagamento</h3>
              <div className="grid grid-cols-2 gap-2">
                {PAYMENT_METHODS.map(pm => (
                  <button
                    key={pm}
                    disabled={isReadOnly}
                    onClick={() => setOrder(o => ({ ...o, payment_method: pm }))}
                    className={`px-3 py-2 rounded-lg text-sm font-medium border transition-colors ${order.payment_method === pm ? 'bg-amber-500 text-white border-amber-500' : 'border-slate-200 text-slate-600 hover:border-amber-300 hover:bg-amber-50'} disabled:opacity-50`}
                  >
                    {pm}
                  </button>
                ))}
              </div>
              {!isReadOnly && (
                <p className="text-xs text-slate-400">
                  A forma de pagamento é registrada no módulo Financeiro após a conclusão operacional.
                </p>
              )}
            </div>

            {!isNew && !isReadOnly && (
              <div className="flex flex-col gap-2.5">
                {unpaidBoletosCount > 0 && (
                  <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-xs text-amber-800 flex items-start gap-2">
                    <AlertCircle size={15} className="text-amber-600 flex-shrink-0 mt-0.5" />
                    <span>
                      Existem <strong>{unpaidBoletosCount}</strong> boleto(s) em aberto vinculados a esta OS. Ao concluir, o valor do boleto será sincronizado automaticamente para <strong>R$ {financials.grandTotal.toFixed(2)}</strong>.
                    </span>
                  </div>
                )}
                <button
                  onClick={finalizeOS}
                  disabled={finalizing}
                  className="w-full flex items-center justify-center gap-2 bg-green-600 hover:bg-green-700 disabled:opacity-50 text-white py-3 rounded-xl font-semibold text-sm transition-colors"
                >
                  {finalizing ? <Loader2 size={16} className="animate-spin" /> : <CheckCircle2 size={16} />}
                  Concluir OS e Liberar para Financeiro
                </button>
                <button
                  onClick={cancelOS}
                  disabled={canceling}
                  className="w-full flex items-center justify-center gap-2 bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white py-3 rounded-xl font-semibold text-sm transition-colors"
                >
                  {canceling ? <Loader2 size={16} className="animate-spin" /> : <X size={16} />}
                  Cancelar Ordem de Serviço
                </button>
              </div>
            )}

            {isConcluida && (
              <div className="space-y-3">
                <div className="flex items-start gap-3 bg-green-50 border border-green-200 rounded-xl p-4 text-green-700">
                  <CheckCircle2 size={20} className="flex-shrink-0 mt-0.5" />
                  <div>
                    <p className="font-semibold text-sm">OS Concluída Operacionalmente</p>
                    <p className="text-xs mt-0.5">
                      Serviço encerrado em {formatDateTime(order.data_conclusao ?? order.updated_at ?? null)}.
                    </p>
                  </div>
                </div>

                {isPaid ? (
                  <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-4 space-y-3">
                    <div className="flex items-start gap-3 text-emerald-800">
                      <CreditCard size={20} className="flex-shrink-0 mt-0.5 text-emerald-600" />
                      <div>
                        <p className="font-semibold text-sm">Pagamento Quitado no Financeiro</p>
                        <p className="text-xs text-emerald-700 mt-0.5">
                          Pago em {formatDateTime(order.paid_at ?? null)}{order.payment_method ? ` via ${order.payment_method}` : ''}. A edição direta de peças e valores fica bloqueada enquanto o pagamento estiver confirmado.
                        </p>
                      </div>
                    </div>
                    {isAdmin && (
                      <button
                        onClick={() => openReopenModal('reverse_payment')}
                        className="w-full flex items-center justify-center gap-2 bg-amber-600 hover:bg-amber-700 text-white py-2.5 rounded-xl font-semibold text-sm transition-colors"
                      >
                        <ShieldAlert size={16} />
                        Estornar Pagamento e Reabrir OS
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 space-y-3">
                    <div className="flex items-start gap-3 text-amber-800">
                      <CreditCard size={20} className="flex-shrink-0 mt-0.5 text-amber-500" />
                      <div>
                        <p className="font-semibold text-sm">Pagamento pendente no módulo Financeiro</p>
                        <p className="text-xs text-amber-700 mt-0.5">
                          O pagamento desta OS deve ser registrado no módulo <strong>Financeiro</strong>. Caso precise lançar peças, corrigir valores de manutenção ou ajustar o diagnóstico, reabra a OS abaixo.
                        </p>
                      </div>
                    </div>
                    {isAdmin && (
                      <button
                        onClick={() => openReopenModal('reopen')}
                        className="w-full flex items-center justify-center gap-2 bg-indigo-600 hover:bg-indigo-700 text-white py-2.5 rounded-xl font-semibold text-sm transition-colors"
                      >
                        <RotateCcw size={16} />
                        Reabrir OS para Edição Administrativa
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

            {isCanceled && (
              <div className="space-y-3">
                <div className="flex items-start gap-3 bg-red-50 border border-red-200 rounded-xl p-4 text-red-700">
                  <AlertCircle size={20} className="flex-shrink-0 mt-0.5 text-red-500" />
                  <div>
                    <p className="font-semibold text-sm">OS Cancelada</p>
                    <p className="text-xs mt-0.5">
                      Esta ordem de serviço foi cancelada em {formatDateTime(order.updated_at ?? null)} e os lançamentos de estoque e financeiro correspondentes foram anulados.
                    </p>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* HISTORY TAB */}
        {tab === 'history' && (
          <div className="space-y-6 max-w-2xl">
            {/* OS Stage & Audit History */}
            <div className="space-y-2.5">
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-400">
                Histórico de Etapas e Auditoria da OS ({stageHistory.length})
              </h3>
              {stageHistory.length === 0 ? (
                <div className="bg-white rounded-xl border border-slate-200 p-6 text-center text-slate-400 text-sm">
                  Nenhuma movimentação de etapa registrada para esta OS.
                </div>
              ) : (
                stageHistory.map(sh => (
                  <div key={sh.id} className="bg-white rounded-xl border border-slate-200 p-4">
                    <div className="flex items-center justify-between gap-2 flex-wrap mb-1.5">
                      <div className="flex items-center gap-2 text-xs font-semibold">
                        <span className="px-2 py-0.5 rounded-full bg-slate-100 text-slate-600">
                          {sh.from_status || 'Abertura'}
                        </span>
                        <ArrowRight size={12} className="text-amber-500" />
                        <span className={`px-2 py-0.5 rounded-full font-bold ${
                          sh.to_status === 'Concluída'
                            ? 'bg-emerald-100 text-emerald-700'
                            : sh.to_status === 'Aguardando Conferência'
                            ? 'bg-indigo-100 text-indigo-700'
                            : sh.to_status === 'Cancelada'
                            ? 'bg-red-100 text-red-700'
                            : 'bg-amber-100 text-amber-700'
                        }`}>
                          {sh.to_status}
                        </span>
                      </div>
                      <span className="text-xs text-slate-400 flex items-center gap-1">
                        <Clock size={11} />
                        {formatDateTime(sh.created_at)}
                      </span>
                    </div>
                    <p className="text-xs text-slate-500 flex items-center gap-1.5">
                      <User size={12} className="text-slate-400" />
                      <span className="font-medium text-slate-700">{sh.changed_by_name || 'Sistema'}</span>
                    </p>
                    {sh.notes && (
                      <p className="text-sm text-slate-600 mt-1.5 bg-slate-50 border border-slate-100 rounded-lg px-3 py-2">
                        {sh.notes}
                      </p>
                    )}
                  </div>
                ))
              )}
            </div>

            {/* Customer Contact History */}
            <div className="space-y-2.5">
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-400">
                Histórico de Contatos do Cliente ({history.length})
              </h3>
              {history.length === 0 ? (
                <div className="text-center py-8 text-slate-400 bg-white rounded-xl border border-slate-200">
                  <History size={28} className="mx-auto mb-2 opacity-30" />
                  <p className="text-sm">Nenhum contato registrado para este cliente</p>
                </div>
              ) : (
                history.map(h => (
                  <div key={h.id} className="bg-white rounded-xl border border-slate-200 p-4">
                    <div className="flex items-start justify-between gap-2 mb-1">
                      <p className="font-semibold text-sm text-slate-800">{h.subject}</p>
                      <span className="text-xs text-slate-400 flex-shrink-0">{formatDateTime(h.contacted_at)}</span>
                    </div>
                    <p className="text-xs text-slate-500 uppercase tracking-wide mb-1">{h.contact_type}</p>
                    {h.details && <p className="text-sm text-slate-600">{h.details}</p>}
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div>

      {/* Lightbox */}
      {lightboxUrl && (
        <div
          className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center p-4"
          onClick={() => setLightboxUrl(null)}
        >
          <div className="absolute top-4 right-4 flex items-center gap-2">
            <button
              className="text-white/80 hover:text-white bg-black/40 rounded-full p-2"
              onClick={(e) => {
                e.stopPropagation();
                const idx = attachments.findIndex(a => a.photo_url === lightboxUrl);
                handleDownloadPhoto(lightboxUrl, idx !== -1 ? idx : 0);
              }}
              title="Baixar Foto"
            >
              <Download size={20} />
            </button>
            <button
              className="text-white/80 hover:text-white bg-black/40 rounded-full p-2"
              onClick={() => setLightboxUrl(null)}
              title="Fechar"
            >
              <X size={20} />
            </button>
          </div>
          <img
            src={lightboxUrl}
            alt="Foto ampliada"
            className="max-w-full max-h-full rounded-xl shadow-2xl"
            onClick={e => e.stopPropagation()}
          />
        </div>
      )}
      {/* QR Code / CPF Modal */}
      {showQRModal && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-xl border border-slate-200 w-full max-w-md overflow-hidden">
            {/* Header */}
            <div className="bg-amber-500 px-6 py-4 flex items-center justify-between text-white">
              <div className="flex items-center gap-2">
                <QrCode size={20} />
                <h3 className="font-bold text-lg">CPF da Máquina (QR Code)</h3>
              </div>
              <button 
                onClick={() => setShowQRModal(false)}
                className="text-white/80 hover:text-white transition-colors"
              >
                <X size={20} />
              </button>
            </div>

            {/* Content */}
            <div className="p-6 flex flex-col items-center">
              <p className="text-sm text-slate-500 text-center mb-6">
                Cole esta etiqueta na máquina para que qualquer pessoa possa acompanhar o histórico completo de manutenções dela.
              </p>

              {/* Label Preview (Square 1:1 format to match 5x5cm) */}
              <div className="border-2 border-amber-500 rounded-xl p-4 w-64 h-64 bg-white shadow-md flex flex-col justify-between items-center text-center">
                <div className="font-bold text-amber-600 text-xs tracking-wider border-b border-amber-100 pb-1 w-full text-center">
                  REFRIMAQ CONNECT
                </div>
                <div className="w-28 h-28 my-1 bg-slate-50 flex items-center justify-center border border-slate-100 rounded-lg overflow-hidden">
                  <img
                    src={`https://api.qrserver.com/v1/create-qr-code/?size=160x160&data=${encodeURIComponent(
                      `${window.location.origin}/?publicEquipmentId=${order.equipment_id || ''}`
                    )}`}
                    alt="QR Code"
                    className="w-full h-full object-contain"
                  />
                </div>
                <div className="text-left text-[10px] text-slate-700 w-full space-y-0.5 leading-tight">
                  <div className="truncate"><span className="font-semibold text-slate-900">Equipamento:</span> {order.equip_type || '—'}</div>
                  <div className="truncate"><span className="font-semibold text-slate-900">Marca/Mod:</span> {order.equip_brand || '—'} / {order.equip_model || '—'}</div>
                  <div className="truncate"><span className="font-semibold text-slate-900">Série:</span> {order.equip_serial || '—'}</div>
                  <div className="truncate"><span className="font-semibold text-slate-900">CPF Máquina:</span> {order.equipment_id ? order.equipment_id.substring(0, 8).toUpperCase() : '—'}</div>
                  <div className="truncate"><span className="font-semibold text-slate-900">Cliente:</span> {selectedCustomer?.name || '—'}</div>
                </div>
              </div>
            </div>

            {/* Footer */}
            <div className="bg-slate-50 px-6 py-4 flex gap-3 justify-end border-t border-slate-100">
              <button
                onClick={() => setShowQRModal(false)}
                className="px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors"
              >
                Fechar
              </button>
              <button
                onClick={handlePrintQRCode}
                className="px-4 py-2 text-sm font-medium text-white bg-amber-500 rounded-lg hover:bg-amber-600 transition-colors flex items-center gap-1.5 shadow-sm"
              >
                <QrCode size={16} />
                Imprimir Etiqueta
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Reopen / Reverse Payment Modal */}
      {reopenModalMode && (() => {
        const isReverse = reopenModalMode === 'reverse_payment';
        const minChars = isReverse ? 10 : 5;
        const reasonValid = reopenReason.trim().length >= minChars;
        const canSubmit = !reopening && reasonValid && (!isReverse || reopenConfirmChecked);
        return (
          <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4">
            <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md overflow-hidden">
              <div className={`px-6 py-4 flex items-center justify-between text-white ${isReverse ? 'bg-amber-600' : 'bg-indigo-600'}`}>
                <div className="flex items-center gap-2">
                  {isReverse ? <ShieldAlert size={20} /> : <RotateCcw size={20} />}
                  <h3 className="font-bold text-base">
                    {isReverse ? 'Estornar Pagamento e Reabrir OS' : 'Reabrir OS para Edição'}
                  </h3>
                </div>
                <button
                  onClick={() => setReopenModalMode(null)}
                  disabled={reopening}
                  className="text-white/80 hover:text-white transition-colors"
                >
                  <X size={20} />
                </button>
              </div>

              <div className="p-6 space-y-4">
                <div className={`rounded-xl p-3.5 text-xs border ${
                  isReverse
                    ? 'bg-red-50 border-red-200 text-red-900'
                    : 'bg-indigo-50 border-indigo-200 text-indigo-900'
                }`}>
                  {isReverse ? (
                    <p>
                      <strong>Atenção financeira:</strong> esta OS está marcada como <strong>Paga</strong>. Ao confirmar, o pagamento será estornado (<code>status_financeiro = pendente</code>, <code>paid_at = null</code>), eventual baixa de estoque desta OS será revertida com segurança, e a ação ficará gravada na <strong>Auditoria Financeira</strong>.
                    </p>
                  ) : (
                    <p>
                      A OS voltará para <strong>Aguardando Conferência</strong> totalmente destravada para você lançar peças, mão de obra e diagnóstico. Se houve baixa de estoque anteriormente, ela será estornada automaticamente (sem gerar estoque fantasma se fechada pelo técnico).
                    </p>
                  )}
                </div>

                <div>
                  <label className="text-xs font-semibold text-slate-500 block mb-1.5">Atalhos rápidos de motivo</label>
                  <div className="flex flex-wrap gap-1.5">
                    {REOPEN_QUICK_REASONS.map(q => (
                      <button
                        key={q}
                        type="button"
                        onClick={() => setReopenReason(q)}
                        className={`text-[11px] px-2.5 py-1 rounded-full border transition-colors ${
                          reopenReason === q
                            ? 'bg-indigo-600 text-white border-indigo-600'
                            : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
                        }`}
                      >
                        {q}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="text-xs font-semibold text-slate-600 block mb-1.5">
                    Justificativa obrigatória <span className="text-red-500">*</span>
                  </label>
                  <textarea
                    rows={3}
                    value={reopenReason}
                    onChange={e => setReopenReason(e.target.value)}
                    placeholder={isReverse
                      ? 'Explique o motivo do estorno e ajuste de valores (mín. 10 caracteres)...'
                      : 'Informe o motivo da reabertura (mín. 5 caracteres)...'}
                    className="w-full border border-slate-200 rounded-xl p-3 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/30 resize-none"
                  />
                  {!reasonValid && reopenReason.length > 0 && (
                    <p className="text-xs text-red-600 mt-1">
                      Informe pelo menos {minChars} caracteres na justificativa.
                    </p>
                  )}
                </div>

                {isReverse && (
                  <label className="flex items-start gap-2.5 p-3 rounded-xl bg-amber-50 border border-amber-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={reopenConfirmChecked}
                      onChange={e => setReopenConfirmChecked(e.target.checked)}
                      className="mt-0.5 w-4 h-4 accent-amber-600"
                    />
                    <span className="text-xs text-amber-900 font-medium leading-snug">
                      Confirmo o estorno do pagamento registrado e estou ciente de que a OS precisará ser concluída e baixada novamente no Financeiro.
                    </span>
                  </label>
                )}
              </div>

              <div className="bg-slate-50 px-6 py-4 flex gap-3 justify-end border-t border-slate-100">
                <button
                  onClick={() => setReopenModalMode(null)}
                  disabled={reopening}
                  className="px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors"
                >
                  Cancelar
                </button>
                <button
                  onClick={handleConfirmReopen}
                  disabled={!canSubmit}
                  className={`px-4 py-2 text-sm font-semibold text-white rounded-lg disabled:opacity-50 transition-colors flex items-center gap-1.5 shadow-sm ${
                    isReverse ? 'bg-amber-600 hover:bg-amber-700' : 'bg-indigo-600 hover:bg-indigo-700'
                  }`}
                >
                  {reopening ? <Loader2 size={15} className="animate-spin" /> : <RotateCcw size={15} />}
                  {isReverse ? 'Confirmar Estorno e Reabrir' : 'Confirmar Reabertura'}
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
