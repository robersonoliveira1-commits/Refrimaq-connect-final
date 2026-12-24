import assert from 'node:assert/strict';
import {
  EligibleServiceOrder,
  TECH_PAYMENT_EXPENSE_CATEGORY,
  buildExpenseMirrorPayload,
  calculateTechnicianSplit,
  calculateTechnicianSplitFromCustomAmount,
  detectPaymentDivergences,
  getOrderCompetenceMonth,
  groupReleaseQueueByTechnician,
  isOrderEligibleForTechPayment,
  parsePtBrMoneyInput,
  validateManualItem,
  validateMarkAsPaidInput,
} from '../src/lib/technicianPaymentsEngine';
import { TechnicianPaymentItem } from '../src/lib/types';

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

console.log('Running technicianPaymentsEngine tests...');

test('C1/R2/R4: calcula divisão 70/30 arredondando uma única vez sobre o total (1234.56 -> 864.19)', () => {
  const split = calculateTechnicianSplit(1234.56);
  assert.equal(split.laborTotal, 1234.56);
  assert.equal(split.techPercent, 70);
  assert.equal(split.workshopPercent, 30);
  assert.equal(split.amountDue, 864.19);
  assert.equal(split.workshopShare, 370.37);
});

test('C1/R4: soma de várias OS arredonda sobre o total e não item a item', () => {
  // 33.33 * 3 = 99.99 -> 99.99 * 0.70 = 69.993 -> 69.99
  // (Se arredondasse item a item: 23.33 * 3 = 69.99; testando 10.01 * 3 = 30.03 -> 30.03*0.70 = 21.021 -> 21.02 vs 7.01*3=21.03)
  const split = calculateTechnicianSplit(10.01 + 10.01 + 10.01);
  assert.equal(split.laborTotal, 30.03);
  assert.equal(split.amountDue, 21.02);
  assert.equal(split.workshopShare, 9.01);
});

test('C2/R10: OS concluída mas NÃO paga pelo cliente não entra na fila; ao virar pago entra automaticamente', () => {
  const osConcluidaNaoPaga: EligibleServiceOrder = {
    id: 'os-1',
    order_number: 101,
    technician_id: 'tech-1',
    status: 'Concluída',
    status_financeiro: 'pendente',
    paid_at: null,
    labor_cost: 500,
    customers: { name: 'Bar Central' },
  };
  const osPagaSemMo: EligibleServiceOrder = {
    id: 'os-2',
    order_number: 102,
    technician_id: 'tech-1',
    status: 'Concluída',
    status_financeiro: 'pago',
    paid_at: '2026-12-10T15:00:00Z',
    labor_cost: 0,
    customers: { name: 'Garantia Zero' },
  };
  const osPagaElegivel: EligibleServiceOrder = {
    id: 'os-3',
    order_number: 103,
    technician_id: 'tech-1',
    status: 'Concluída',
    status_financeiro: 'pago',
    paid_at: '2026-12-10T15:00:00Z',
    labor_cost: 1234.56,
    customers: { name: 'Choperia Sul' },
  };

  const emptyLinked = new Set<string>();
  assert.equal(isOrderEligibleForTechPayment(osConcluidaNaoPaga, emptyLinked), false);
  assert.equal(isOrderEligibleForTechPayment(osPagaSemMo, emptyLinked), false);
  assert.equal(isOrderEligibleForTechPayment(osPagaElegivel, emptyLinked), true);

  const groups = groupReleaseQueueByTechnician(
    [osConcluidaNaoPaga, osPagaSemMo, osPagaElegivel],
    [{ id: 'tech-1', full_name: 'Carlos Técnico' }],
    emptyLinked,
    '2026-12'
  );
  assert.equal(groups.length, 1);
  assert.equal(groups[0].orders.length, 1);
  assert.equal(groups[0].orders[0].id, 'os-3');
  assert.equal(groups[0].amountDue, 864.19);
});

test('C3/R8: OS vinculada a pagamento ativo não é elegível; após cancelamento (remoção) volta a ser elegível', () => {
  const os: EligibleServiceOrder = {
    id: 'os-10',
    order_number: 210,
    technician_id: 'tech-1',
    status: 'Concluída',
    status_financeiro: 'pago',
    paid_at: '2026-12-15T14:00:00Z',
    labor_cost: 300,
  };

  assert.equal(isOrderEligibleForTechPayment(os, new Set(['os-10'])), false);
  assert.equal(isOrderEligibleForTechPayment(os, new Set()), true);
});

test('C4/R10: detecta divergência quando OS vinculada a pagamento pago/assinado foi estornada', () => {
  const items: TechnicianPaymentItem[] = [
    {
      id: 'it-1',
      payment_id: 'pay-1',
      service_order_id: 'os-estornada',
      labor_cost_snapshot: 400,
      description: 'OS #0050 — Cliente X',
      created_at: '2026-12-15T10:00:00Z',
      service_orders: {
        id: 'os-estornada',
        order_number: 50,
        status: 'Aguardando Conferência',
        status_financeiro: 'pendente',
        paid_at: null,
        labor_cost: 400,
        customers: { name: 'Cliente X' },
      },
    },
    {
      id: 'it-2',
      payment_id: 'pay-1',
      service_order_id: 'os-ok',
      labor_cost_snapshot: 200,
      description: 'OS #0051 — Cliente Y',
      created_at: '2026-12-15T10:00:00Z',
      service_orders: {
        id: 'os-ok',
        order_number: 51,
        status: 'Concluída',
        status_financeiro: 'pago',
        paid_at: '2026-12-12T10:00:00Z',
        labor_cost: 200,
        customers: { name: 'Cliente Y' },
      },
    },
  ];

  // Em pagamento pago/assinado -> alerta divergência apenas para os-estornada
  const divsPago = detectPaymentDivergences({ status: 'pago' }, items);
  assert.equal(divsPago.length, 1);
  assert.equal(divsPago[0].serviceOrderId, 'os-estornada');

  const divsAssinado = detectPaymentDivergences({ status: 'assinado' }, items);
  assert.equal(divsAssinado.length, 1);

  // Em pendente não gera alerta de divergência (trigger remove automaticamente)
  assert.equal(detectPaymentDivergences({ status: 'pendente' }, items).length, 0);
});

test('C5/R3: lançamento manual exige descrição obrigatória e valor positivo', () => {
  assert.ok(validateManualItem('', 100));
  assert.ok(validateManualItem('   ', 100));
  assert.ok(validateManualItem('Diária extra', 0));
  assert.ok(validateManualItem('Diária extra', -50));
  assert.equal(validateManualItem('Diária extra instalação', 250), null);
});

test('C6/R6 & R9: marcar pago exige comprovante/data/forma e monta espelho em expenses', () => {
  assert.ok(validateMarkAsPaidInput({ hasReceipt: false, paidDate: '2026-12-23', paymentMethod: 'pix' }));
  assert.ok(validateMarkAsPaidInput({ hasReceipt: true, paidDate: '', paymentMethod: 'pix' }));
  assert.ok(validateMarkAsPaidInput({ hasReceipt: true, paidDate: '2026-12-23', paymentMethod: 'boleto' }));
  assert.equal(validateMarkAsPaidInput({ hasReceipt: true, paidDate: '2026-12-23', paymentMethod: 'pix' }), null);

  const mirror = buildExpenseMirrorPayload({
    technicianName: 'Carlos Técnico',
    periodStart: '2026-12-01',
    periodEnd: '2026-12-31',
    amountDue: 864.19,
    paidDateKey: '2026-12-23',
    paidAtIso: '2026-12-23T15:00:00.000Z',
    transferReceiptUrl: 'receipts/pay1.jpg',
  });
  assert.equal(mirror.status, 'pago');
  assert.equal(mirror.category, TECH_PAYMENT_EXPENSE_CATEGORY);
  assert.equal(mirror.amount, 864.19);
  assert.equal(mirror.due_date, '2026-12-23');
  assert.equal(mirror.attachment_url, 'receipts/pay1.jpg');
  assert.ok(mirror.description.includes('Carlos Técnico'));
});

test('Competência pelo mês do paid_at sem deslocamento UTC-3', () => {
  assert.equal(getOrderCompetenceMonth('2026-12-01'), '2026-12');
  assert.equal(getOrderCompetenceMonth('2026-11-30T15:00:00Z'), '2026-11');
});

test('Edição manual do percentual e do valor em R$ a ser pago ao técnico (padrão 70%)', () => {
  // Percentual customizado calcula workshopPercent automaticamente (100 - techPercent)
  const split60 = calculateTechnicianSplit(86, 60);
  assert.equal(split60.techPercent, 60);
  assert.equal(split60.workshopPercent, 40);
  assert.equal(split60.amountDue, 51.6);
  assert.equal(split60.workshopShare, 34.4);

  const split100 = calculateTechnicianSplit(86, 100);
  assert.equal(split100.techPercent, 100);
  assert.equal(split100.workshopPercent, 0);
  assert.equal(split100.amountDue, 86);
  assert.equal(split100.workshopShare, 0);

  // Valor customizado em R$ preserva exatamente o valor digitado e deriva % + parte oficina
  const custom = calculateTechnicianSplitFromCustomAmount(86, 60);
  assert.equal(custom.laborTotal, 86);
  assert.equal(custom.amountDue, 60);
  assert.equal(custom.workshopShare, 26);
  assert.equal(custom.techPercent, 69.77);
  assert.equal(custom.workshopPercent, 30.23);

  // Parser PT-BR de moeda
  assert.equal(parsePtBrMoneyInput('60,20'), 60.2);
  assert.equal(parsePtBrMoneyInput('1.250,50'), 1250.5);
  assert.equal(parsePtBrMoneyInput('60.20'), 60.2);
  assert.equal(parsePtBrMoneyInput('R$ 80,00'), 80);
  assert.equal(parsePtBrMoneyInput(''), null);
  assert.equal(parsePtBrMoneyInput('abc'), null);
});

console.log(`All ${passed} technicianPaymentsEngine tests passed!`);
