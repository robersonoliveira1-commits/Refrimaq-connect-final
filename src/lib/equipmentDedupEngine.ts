export interface EquipmentDraft {
  equipment_id?: string | null;
  customer_id?: string | null;
  equip_type?: string | null;
  equip_brand?: string | null;
  equip_model?: string | null;
  equip_serial?: string | null;
  equip_gas?: string | null;
  equip_voltage?: string | null;
}

export interface CustomerEquipmentRecord {
  id: string;
  customer_id: string;
  equip_type?: string | null;
  equip_brand?: string | null;
  equip_model?: string | null;
  equip_serial?: string | null;
  equip_gas?: string | null;
  equip_voltage?: string | null;
  created_at?: string | null;
}

export interface EquipmentMatchResult {
  match: CustomerEquipmentRecord | null;
  reason: 'id' | 'serial' | 'fingerprint' | null;
}

const SERIAL_PLACEHOLDERS = new Set([
  'SN',
  'SEM',
  'SEMSERIE',
  'SEMNUMERO',
  'NA',
  'NI',
  'NAOINFORMADO',
  'NAOTEM',
  'NENHUM',
  '0',
  '00',
  '000',
]);

/**
 * Normaliza o número de série para deduplicação:
 * - remove espaços, hífens, pontos e barras
 * - converte para maiúsculas
 * - trata placeholders genéricos ("S/N", "SN", "Sem série", "N/A") como vazio ("")
 */
export function normalizeEquipmentSerial(serial: string | null | undefined): string {
  const cleaned = String(serial ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toUpperCase()
    .replace(/[\s\-./_]+/g, '');

  if (!cleaned || SERIAL_PLACEHOLDERS.has(cleaned)) {
    return '';
  }
  return cleaned;
}

export function normalizeEquipmentText(value: string | null | undefined): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/**
 * Evita criação de máquinas "fantasmas" vazias (ex.: só equip_type='Chopeira Elétrica' sem identificação).
 * Exige número de série válido OU (marca E modelo preenchidos).
 */
export function hasMeaningfulEquipmentIdentity(draft: EquipmentDraft): boolean {
  if (normalizeEquipmentSerial(draft.equip_serial).length > 0) {
    return true;
  }
  const hasBrand = normalizeEquipmentText(draft.equip_brand).length > 0;
  const hasModel = normalizeEquipmentText(draft.equip_model).length > 0;
  return hasBrand && hasModel;
}

/**
 * Procura máquina já cadastrada do mesmo cliente para reutilizar em vez de duplicar:
 * 1. Mesmo `equipment_id` já vinculado na OS
 * 2. Mesmo número de série normalizado (ignora maiúsculas, espaços, hífens)
 * 3. Mesma assinatura (tipo + marca + modelo + voltagem) quando sem série conflitante
 */
export function findMatchingCustomerEquipment(
  draft: EquipmentDraft,
  existingList: CustomerEquipmentRecord[]
): EquipmentMatchResult {
  const candidates = draft.customer_id
    ? existingList.filter(eq => eq.customer_id === draft.customer_id)
    : existingList;

  if (draft.equipment_id) {
    const byId = candidates.find(eq => eq.id === draft.equipment_id);
    if (byId) return { match: byId, reason: 'id' };
  }

  const targetSerial = normalizeEquipmentSerial(draft.equip_serial);
  if (targetSerial) {
    const bySerial = candidates.find(
      eq => normalizeEquipmentSerial(eq.equip_serial) === targetSerial
    );
    if (bySerial) return { match: bySerial, reason: 'serial' };
  }

  const targetBrand = normalizeEquipmentText(draft.equip_brand);
  const targetModel = normalizeEquipmentText(draft.equip_model);
  if (targetBrand && targetModel) {
    const targetType = normalizeEquipmentText(draft.equip_type);
    const targetVolt = normalizeEquipmentText(draft.equip_voltage);

    const byFingerprint = candidates.find(eq => {
      const eqSerial = normalizeEquipmentSerial(eq.equip_serial);
      // Se ambos possuem séries reais e diferentes, são máquinas distintas
      if (targetSerial && eqSerial && targetSerial !== eqSerial) return false;
      if (normalizeEquipmentText(eq.equip_brand) !== targetBrand) return false;
      if (normalizeEquipmentText(eq.equip_model) !== targetModel) return false;
      if (targetType && normalizeEquipmentText(eq.equip_type) && normalizeEquipmentText(eq.equip_type) !== targetType) {
        return false;
      }
      if (targetVolt && normalizeEquipmentText(eq.equip_voltage) && normalizeEquipmentText(eq.equip_voltage) !== targetVolt) {
        return false;
      }
      return true;
    });
    if (byFingerprint) return { match: byFingerprint, reason: 'fingerprint' };
  }

  return { match: null, reason: null };
}

/**
 * Monta payload de atualização preservando dados já cadastrados na ficha da máquina
 * (nunca sobrescreve um campo preenchido da ficha com string vazia).
 */
export function mergeEquipmentUpdatePayload(
  existing: CustomerEquipmentRecord,
  draft: EquipmentDraft
): {
  equip_type: string;
  equip_brand: string;
  equip_model: string;
  equip_serial: string;
  equip_gas: string;
  equip_voltage: string;
} {
  const pick = (incoming: string | null | undefined, current: string | null | undefined) => {
    const inc = String(incoming ?? '').trim();
    const cur = String(current ?? '').trim();
    return inc || cur;
  };
  return {
    equip_type: pick(draft.equip_type, existing.equip_type),
    equip_brand: pick(draft.equip_brand, existing.equip_brand),
    equip_model: pick(draft.equip_model, existing.equip_model),
    equip_serial: pick(draft.equip_serial, existing.equip_serial),
    equip_gas: pick(draft.equip_gas, existing.equip_gas),
    equip_voltage: pick(draft.equip_voltage, existing.equip_voltage),
  };
}

export function buildEquipmentDisplayLabel(eq: CustomerEquipmentRecord): string {
  const name = [eq.equip_brand, eq.equip_model].filter(Boolean).join(' ').trim()
    || eq.equip_type
    || 'Equipamento sem nome';
  const serial = eq.equip_serial?.trim();
  const volt = eq.equip_voltage?.trim();
  const cpf = `#${eq.id.slice(0, 8).toUpperCase()}`;
  return [name, serial ? `S/N: ${serial}` : null, volt || null, cpf].filter(Boolean).join(' • ');
}
