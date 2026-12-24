import assert from 'node:assert/strict';
import {
  CustomerEquipmentRecord,
  buildEquipmentDisplayLabel,
  findMatchingCustomerEquipment,
  hasMeaningfulEquipmentIdentity,
  mergeEquipmentUpdatePayload,
  normalizeEquipmentSerial,
} from '../src/lib/equipmentDedupEngine';

let passed = 0;

function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  PASS: ${name}`);
  } catch (err) {
    console.error(`  FAIL: ${name}`);
    throw err;
  }
}

console.log('Running equipmentDedupEngine tests...');

test('normalizeEquipmentSerial normaliza caixa, espaços e hífens e ignora placeholders S/N', () => {
  assert.equal(normalizeEquipmentSerial(' 260523-00088190 '), '26052300088190');
  assert.equal(normalizeEquipmentSerial('111415f'), '111415F');
  assert.equal(normalizeEquipmentSerial('S/N'), '');
  assert.equal(normalizeEquipmentSerial('SN'), '');
  assert.equal(normalizeEquipmentSerial('Sem série'), '');
  assert.equal(normalizeEquipmentSerial('N/A'), '');
  assert.equal(normalizeEquipmentSerial(''), '');
});

test('hasMeaningfulEquipmentIdentity bloqueia máquina fantasma só com equip_type', () => {
  assert.equal(
    hasMeaningfulEquipmentIdentity({
      equip_type: 'Chopeira Elétrica',
      equip_brand: '',
      equip_model: '',
      equip_serial: '',
    }),
    false
  );
  assert.equal(
    hasMeaningfulEquipmentIdentity({
      equip_type: 'Chopeira Elétrica',
      equip_brand: 'MEMO',
      equip_model: '',
      equip_serial: 'S/N',
    }),
    false
  );
  assert.equal(
    hasMeaningfulEquipmentIdentity({
      equip_type: 'Chopeira Elétrica',
      equip_brand: 'MEMO',
      equip_model: 'COPA MAIS 2 VIAS',
      equip_serial: '',
    }),
    true
  );
  assert.equal(
    hasMeaningfulEquipmentIdentity({
      equip_serial: '111415F',
    }),
    true
  );
});

test('findMatchingCustomerEquipment encontra por id, serial normalizado e assinatura sem confundir S/N', () => {
  const existing: CustomerEquipmentRecord[] = [
    {
      id: '0ca761b1-e8c8-4866-98d5-694fea9ebf35',
      customer_id: 'cust-1',
      equip_type: 'Chopeira Elétrica',
      equip_brand: 'MEMO',
      equip_model: 'COPA MAIS 2 VIAS',
      equip_serial: '111415F',
      equip_gas: 'R134a',
      equip_voltage: '220V',
    },
    {
      id: '3cfa3009-0000-0000-0000-000000000000',
      customer_id: 'cust-1',
      equip_type: 'Chopeira Elétrica',
      equip_brand: 'Eltz',
      equip_model: '70L',
      equip_serial: 'S/N',
      equip_voltage: '220V',
    },
  ];

  // Match por ID já vinculado (mesmo sem serial)
  const byId = findMatchingCustomerEquipment(
    { customer_id: 'cust-1', equipment_id: '3cfa3009-0000-0000-0000-000000000000' },
    existing
  );
  assert.equal(byId.reason, 'id');
  assert.equal(byId.match?.id, '3cfa3009-0000-0000-0000-000000000000');

  // Match por serial com hífen/minúscula
  const bySerial = findMatchingCustomerEquipment(
    { customer_id: 'cust-1', equip_serial: '111415-f' },
    existing
  );
  assert.equal(bySerial.reason, 'serial');
  assert.equal(bySerial.match?.id, '0ca761b1-e8c8-4866-98d5-694fea9ebf35');

  // Outra máquina com 'SN' e marca/modelo diferentes NÃO deve dar falso match
  const diffMachineWithSN = findMatchingCustomerEquipment(
    { customer_id: 'cust-1', equip_brand: 'Bauer', equip_model: '50L', equip_serial: 'SN' },
    existing
  );
  assert.equal(diffMachineWithSN.match, null);

  // Mesma assinatura (marca + modelo + voltagem) sem série -> reutiliza ficha existente
  const byFp = findMatchingCustomerEquipment(
    { customer_id: 'cust-1', equip_type: 'Chopeira Elétrica', equip_brand: 'eltz', equip_model: '70l', equip_voltage: '220V' },
    existing
  );
  assert.equal(byFp.reason, 'fingerprint');
  assert.equal(byFp.match?.id, '3cfa3009-0000-0000-0000-000000000000');
});

test('mergeEquipmentUpdatePayload nunca apaga campos preenchidos da ficha com vazios', () => {
  const existing: CustomerEquipmentRecord = {
    id: '0ca761b1-e8c8-4866-98d5-694fea9ebf35',
    customer_id: 'cust-1',
    equip_type: 'Chopeira Elétrica',
    equip_brand: 'MEMO',
    equip_model: 'COPA MAIS 2 VIAS',
    equip_serial: '111415F',
    equip_gas: 'R134a',
    equip_voltage: '220V',
  };
  const merged = mergeEquipmentUpdatePayload(existing, {
    equip_type: 'Chopeira Elétrica',
    equip_brand: '',
    equip_model: '',
    equip_serial: '',
    equip_gas: 'R134a',
    equip_voltage: '',
  });
  assert.equal(merged.equip_brand, 'MEMO');
  assert.equal(merged.equip_model, 'COPA MAIS 2 VIAS');
  assert.equal(merged.equip_serial, '111415F');
  assert.equal(merged.equip_voltage, '220V');
  assert.ok(buildEquipmentDisplayLabel(existing).includes('#0CA761B1'));
});

console.log(`All ${passed} equipmentDedupEngine tests passed!`);
