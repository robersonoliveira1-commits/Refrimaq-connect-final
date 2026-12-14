import assert from 'node:assert/strict';
import {
  encodePurchaseMetadataInReason,
  parseMovementPurchaseInfo,
  getMovementCleanReason,
  buildPurchaseExpenseDescription,
  buildMovementsCsv,
} from '../src/lib/partsServicesEngine';

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`  PASS: ${name}`);
}

console.log('Running partsServicesPurchase unit tests...');

test('encodePurchaseMetadataInReason and parseMovementPurchaseInfo round-trip cleanly', () => {
  const encoded = encodePurchaseMetadataInReason('Compra', {
    supplier: 'Metalfrio [Matriz]',
    invoiceNumber: 'NF-98765',
    invoiceUrl: 'https://example.supabase.co/storage/v1/object/public/expenses-attachments/purchase-invoices/nf_1.pdf',
  });

  const parsed = parseMovementPurchaseInfo({ reason: encoded });
  assert.equal(parsed.supplier, 'Metalfrio Matriz');
  assert.equal(parsed.invoiceNumber, 'NF-98765');
  assert.equal(
    parsed.invoiceUrl,
    'https://example.supabase.co/storage/v1/object/public/expenses-attachments/purchase-invoices/nf_1.pdf'
  );
  assert.equal(getMovementCleanReason({ reason: encoded }), 'Compra');
});

test('parseMovementPurchaseInfo prefers dedicated columns over fallback tags', () => {
  const parsed = parseMovementPurchaseInfo({
    reason: 'Compra [Fornecedor: Antigo] [NF: 111]',
    supplier: 'Danfoss Brasil',
    invoice_number: '222333',
    invoice_url: 'https://example.com/nf.pdf',
  });

  assert.equal(parsed.supplier, 'Danfoss Brasil');
  assert.equal(parsed.invoiceNumber, '222333');
  assert.equal(parsed.invoiceUrl, 'https://example.com/nf.pdf');
});

test('buildPurchaseExpenseDescription includes supplier and NF when provided', () => {
  assert.equal(
    buildPurchaseExpenseDescription(5, 'Compressor 1/3HP', {
      supplier: 'Metalfrio',
      invoiceNumber: '12345',
    }),
    'Compra de 5x Compressor 1/3HP — Fornecedor: Metalfrio (NF 12345)'
  );
  assert.equal(
    buildPurchaseExpenseDescription(2, 'Termostato', { supplier: 'Full Gauge' }),
    'Compra de 2x Termostato — Fornecedor: Full Gauge'
  );
  assert.equal(
    buildPurchaseExpenseDescription(1, 'Ventilador', { invoiceNumber: '9988' }),
    'Compra de 1x Ventilador (NF 9988)'
  );
  assert.equal(
    buildPurchaseExpenseDescription(3, 'Relé'),
    'Compra de 3x Relé'
  );
});

test('buildMovementsCsv exports Fornecedor and NF de Compra with clean Motivo', () => {
  const csv = buildMovementsCsv([
    {
      product_id: 'p1',
      product_name: 'Compressor 1/3HP',
      movement_type: 'entrada',
      quantity: 4,
      quantity_before: 2,
      quantity_after: 6,
      reason: 'Compra [Fornecedor: Embraco] [NF: 4567]',
      responsible: 'Roberson Oliveira',
      created_at: '2026-12-14T15:00:00Z',
    },
  ]);

  assert.ok(csv.startsWith('\uFEFF'));
  const [header, row] = csv.slice(1).split('\r\n');
  assert.equal(header, 'Data;Peça;Tipo;Delta;Antes;Depois;Motivo;Fornecedor;NF de Compra;Responsável');
  assert.ok(row.includes('"Compra";"Embraco";"4567";"Roberson Oliveira"'));
});

console.log(`All ${passed} partsServicesPurchase tests passed!`);
