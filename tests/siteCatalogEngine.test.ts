import assert from 'node:assert/strict';
import {
  slugifySiteProduct,
  parseSitePriceInput,
  formatSitePrice,
  suggestSiteSpecs,
  isMissingSiteProductsTableError,
  isMissingItemCodeColumnError,
  isMissingGalleryUrlsColumnError,
  normalizeItemCode,
  normalizeSiteProductImages,
  extractItemCodeTag,
  extractGalleryUrlsTag,
  stripItemCodeTag,
  resolveSiteMediaUrl,
  resolveSiteProductItemCode,
  resolveSiteProductImages,
  embedItemCodeInDescription,
  embedProductMetadataInDescription,
  filterSiteProducts,
  buildSiteCatalogCsv,
  SiteProductRow,
} from '../src/lib/siteCatalogEngine';

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`  PASS: ${name}`);
}

console.log('Running siteCatalogEngine unit tests...');

test('slugifySiteProduct normalizes accents and punctuation', () => {
  assert.equal(
    slugifySiteProduct('Chopeira Elétrica Memo 50L/h — 2 Torneiras!'),
    'chopeira-eletrica-memo-50l-h-2-torneiras'
  );
});

test('parseSitePriceInput supports BR decimal, dot decimal, and empty (sob consulta)', () => {
  assert.equal(parseSitePriceInput('4.490,00'), 4490);
  assert.equal(parseSitePriceInput('R$ 1.455,50'), 1455.5);
  assert.equal(parseSitePriceInput('210.00'), 210);
  assert.equal(parseSitePriceInput(''), null);
  assert.equal(parseSitePriceInput('0'), null);
  assert.equal(formatSitePrice(null), 'Valor sob consulta');
  assert.ok(formatSitePrice(4490).includes('4.490,00'));
});

test('suggestSiteSpecs extracts flow, taps, and voltage cleanly', () => {
  assert.equal(suggestSiteSpecs('Chopeira Elétrica Advantage 70L/h - 2 Torneiras'), '70 L/h · 2 vias');
  assert.equal(suggestSiteSpecs('Caixa Térmica Fest Ice Memo 50L'), '50 L');
});

test('isMissingSiteProductsTableError detects PostgREST and Postgres missing-table errors', () => {
  assert.equal(
    isMissingSiteProductsTableError({
      message: "Could not find the table 'public.site_products' in the schema cache",
      code: 'PGRST205',
    }),
    true
  );
  assert.equal(isMissingSiteProductsTableError({ message: 'permission denied', code: '42501' }), false);
});

test('item_code helpers normalize, detect schema error, and round-trip fallback tag cleanly', () => {
  assert.equal(normalizeItemCode('  MEMO-360  '), 'MEMO-360');
  const embedded = embedItemCodeInDescription('Caixa térmica 360L.', 'MEMO-360');
  assert.ok(embedded.includes('[Cód: MEMO-360]'));
  assert.equal(extractItemCodeTag(embedded), 'MEMO-360');
  assert.equal(stripItemCodeTag(embedded), 'Caixa térmica 360L.');
  assert.equal(resolveSiteProductItemCode('', embedded), 'MEMO-360');
  assert.equal(resolveSiteProductItemCode('SKU-999', embedded), 'SKU-999');

  assert.equal(
    isMissingItemCodeColumnError({
      message: "Could not find the 'item_code' column of 'site_products' in the schema cache",
      code: 'PGRST204',
    }),
    true
  );
  assert.equal(
    isMissingItemCodeColumnError({ message: 'duplicate key value violates unique constraint', code: '23505' }),
    false
  );
});

test('filterSiteProducts and buildSiteCatalogCsv work cleanly with item_code', () => {
  const sample: SiteProductRow[] = [
    {
      id: '1',
      slug: 'chopeira-small-50',
      item_code: 'MEMO-50-2T',
      title: 'Chopeira Elétrica Small 50L/h',
      category_id: 'chopeiras-eletricas',
      category_label: 'Chopeiras Elétricas',
      brand: 'Memo',
      price: 4490,
      specs: '50 L/h · 2 vias',
      description: 'Compacta em inox.',
      image_url: '/media/products/small.jpg',
      gallery_urls: ['/media/products/small.jpg', '/media/products/small-2.jpg'],
      featured: true,
      active: true,
      sort_order: 1,
    },
    {
      id: '2',
      slug: 'torre-naja-memo',
      item_code: '',
      title: 'Torre Naja Plus Memo 2 Torneiras',
      category_id: 'torres',
      category_label: 'Torres de Chopp',
      brand: 'Memo',
      price: null,
      specs: '2 vias',
      description: 'Acabamento em inox 304.',
      image_url: '/media/products/torre-naja.png',
      gallery_urls: ['/media/products/torre-naja.png'],
      featured: false,
      active: false,
      sort_order: 2,
    },
  ];

  assert.equal(filterSiteProducts(sample, { search: 'eletrica' }).length, 1);
  assert.equal(filterSiteProducts(sample, { search: 'MEMO-50-2T' }).length, 1);
  assert.equal(filterSiteProducts(sample, { status: 'hidden' }).length, 1);
  assert.equal(filterSiteProducts(sample, { status: 'featured' }).length, 1);
  assert.equal(filterSiteProducts(sample, { status: 'priced' }).length, 1);
  assert.equal(filterSiteProducts(sample, { status: 'coded' }).length, 1);
  assert.equal(filterSiteProducts(sample, { status: 'no_code' }).length, 1);

  const csv = buildSiteCatalogCsv(sample);
  assert.ok(csv.startsWith('\uFEFFCódigo;Slug;Título;Categoria;'));
  assert.ok(csv.includes('MEMO-50-2T;chopeira-small-50;'));
  assert.ok(csv.includes('4490,00'));
  assert.ok(csv.includes('Sob consulta'));
});

test('resolveSiteMediaUrl prefixes relative /media paths with public site origin while preserving absolute URLs', () => {
  assert.equal(
    resolveSiteMediaUrl('/media/products/caixa-termica-fest-ice-memo-360-litros.png'),
    'https://refrimaq-site.onrender.com/media/products/caixa-termica-fest-ice-memo-360-litros.png'
  );
  assert.equal(
    resolveSiteMediaUrl('media/products/barril.png', 'https://refrimaqrs.com.br/'),
    'https://refrimaqrs.com.br/media/products/barril.png'
  );
  assert.equal(
    resolveSiteMediaUrl('https://jqiktictlttegtyshwsr.supabase.co/storage/v1/object/public/used-items-photos/a.png'),
    'https://jqiktictlttegtyshwsr.supabase.co/storage/v1/object/public/used-items-photos/a.png'
  );
  assert.equal(resolveSiteMediaUrl(''), '');
});

test('gallery_urls helpers cap at 3 photos, deduplicate, and round-trip fallback metadata cleanly', () => {
  const capped = normalizeSiteProductImages([
    'https://cdn.example/1.jpg',
    'https://cdn.example/2.jpg',
    'https://cdn.example/2.jpg',
    'https://cdn.example/3.jpg',
    'https://cdn.example/4.jpg',
  ]);
  assert.deepEqual(capped, [
    'https://cdn.example/1.jpg',
    'https://cdn.example/2.jpg',
    'https://cdn.example/3.jpg',
  ]);

  const embedded = embedProductMetadataInDescription('Chopeira inox 60L/h.', {
    itemCode: 'HUG-60',
    extraGalleryUrls: ['https://cdn.example/2.jpg', 'https://cdn.example/3.jpg'],
  });
  assert.ok(embedded.includes('[Cód: HUG-60]'));
  assert.ok(embedded.includes('[Fotos: https://cdn.example/2.jpg | https://cdn.example/3.jpg]'));
  assert.equal(stripItemCodeTag(embedded), 'Chopeira inox 60L/h.');
  assert.deepEqual(extractGalleryUrlsTag(embedded), [
    'https://cdn.example/2.jpg',
    'https://cdn.example/3.jpg',
  ]);
  assert.deepEqual(resolveSiteProductImages('https://cdn.example/1.jpg', null, embedded), [
    'https://cdn.example/1.jpg',
    'https://cdn.example/2.jpg',
    'https://cdn.example/3.jpg',
  ]);

  assert.equal(
    isMissingGalleryUrlsColumnError({
      message: "Could not find the 'gallery_urls' column of 'site_products' in the schema cache",
      code: 'PGRST204',
    }),
    true
  );
});

console.log(`\nAll ${passed} siteCatalogEngine tests passed!`);
