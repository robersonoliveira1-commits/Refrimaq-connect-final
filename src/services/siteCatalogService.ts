import { supabase } from '../lib/supabase';
import { processImageForSlot } from '../lib/imageAutoFit';
import { getBannerScheduleStatus, getLocalTodayIso } from '../lib/siteBannersEngine';
import {
  SiteCategoryId,
  SiteProductRow,
  embedProductMetadataInDescription,
  getSiteCategoryLabel,
  isMissingGalleryUrlsColumnError,
  isMissingItemCodeColumnError,
  isMissingSiteProductsTableError,
  resolveSiteProductImages,
  resolveSiteProductItemCode,
  stripItemCodeTag,
} from '../lib/siteCatalogEngine';

export interface SiteCatalogBadges {
  newVisitsCount: number | null;
  liveBannersCount: number | null;
}

export async function fetchSiteCatalogBadges(): Promise<SiteCatalogBadges> {
  const [visitsRes, bannersRes] = await Promise.all([
    supabase
      .from('service_requests')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'novo'),
    supabase
      .from('site_banners')
      .select('active, starts_on, ends_on')
      .eq('active', true),
  ]);

  const newVisitsCount =
    !visitsRes.error && typeof visitsRes.count === 'number' ? visitsRes.count : null;

  let liveBannersCount: number | null = null;
  if (!bannersRes.error && bannersRes.data) {
    const today = getLocalTodayIso();
    liveBannersCount = bannersRes.data.filter(
      b =>
        getBannerScheduleStatus(
          b as { active: boolean; starts_on: string | null; ends_on: string | null },
          today
        ) === 'live'
    ).length;
  }

  return { newVisitsCount, liveBannersCount };
}

export interface FetchSiteProductsResult {
  items: SiteProductRow[];
  missingTable: boolean;
  missingItemCodeCol: boolean;
  errorMessage: string | null;
}

export async function fetchAllSiteProducts(): Promise<FetchSiteProductsResult> {
  const all: SiteProductRow[] = [];
  const PAGE_SIZE = 1000;
  let from = 0;
  let hasMore = true;
  let missingItemCodeCol = false;

  while (hasMore) {
    const { data, error } = await supabase
      .from('site_products')
      .select('*')
      .order('sort_order', { ascending: true })
      .order('title', { ascending: true })
      .range(from, from + PAGE_SIZE - 1);

    if (error) {
      if (isMissingSiteProductsTableError(error)) {
        return { items: [], missingTable: true, missingItemCodeCol: false, errorMessage: null };
      }
      return {
        items: [],
        missingTable: false,
        missingItemCodeCol: false,
        errorMessage: `Erro ao carregar catálogo do site: ${error.message}`,
      };
    }

    if (data && data.length > 0) {
      if (from === 0) {
        missingItemCodeCol = !('item_code' in (data[0] as Record<string, unknown>));
      }
      all.push(
        ...(data as Array<Record<string, unknown>>).map(r => {
          const rawDesc = String(r.description ?? '');
          const galleryUrls = resolveSiteProductImages(r.image_url, r.gallery_urls, rawDesc);
          return {
            id: String(r.id),
            slug: String(r.slug ?? ''),
            item_code: resolveSiteProductItemCode(r.item_code, rawDesc),
            title: String(r.title ?? ''),
            category_id: (r.category_id as SiteCategoryId) ?? 'acessorios',
            category_label: String(
              r.category_label ?? getSiteCategoryLabel(String(r.category_id ?? ''))
            ),
            brand: String(r.brand ?? 'Memo'),
            price: r.price !== null && r.price !== undefined ? Number(r.price) : null,
            specs: String(r.specs ?? ''),
            description: stripItemCodeTag(rawDesc),
            image_url: galleryUrls[0] ?? '',
            gallery_urls: galleryUrls,
            featured: Boolean(r.featured),
            active: r.active !== false,
            sort_order: Number(r.sort_order ?? 0),
            created_at: r.created_at ? String(r.created_at) : undefined,
            updated_at: r.updated_at ? String(r.updated_at) : undefined,
          };
        })
      );
      from += PAGE_SIZE;
      if (data.length < PAGE_SIZE) hasMore = false;
    } else {
      hasMore = false;
    }
  }

  return { items: all, missingTable: false, missingItemCodeCol, errorMessage: null };
}

export async function uploadSiteProductImage(
  file: File,
  safeSlug: string,
  suffix: string
): Promise<string> {
  const processed = await processImageForSlot(file, {
    preset: 'product',
    mode: 'auto',
    baseFileName: safeSlug,
  });
  const path = `site-catalog/${safeSlug}-${Date.now()}-${suffix}.${processed.ext}`;

  const primary = await supabase.storage
    .from('used-items-photos')
    .upload(path, processed.file, { upsert: true, contentType: processed.file.type });

  if (!primary.error && primary.data) {
    return supabase.storage.from('used-items-photos').getPublicUrl(primary.data.path).data
      .publicUrl;
  }

  const fallback = await supabase.storage
    .from('product-photos')
    .upload(path, processed.file, { upsert: true, contentType: processed.file.type });
  if (fallback.error || !fallback.data) {
    throw new Error(fallback.error?.message || primary.error?.message || 'Erro no upload da foto.');
  }
  return supabase.storage.from('product-photos').getPublicUrl(fallback.data.path).data.publicUrl;
}

export interface SaveSiteProductInput {
  id: string | null;
  basePayload: Record<string, unknown>;
  cleanDescription: string;
  normalizedCode: string;
  normalizedGallery: string[];
  extraGallery: string[];
  missingItemCodeCol: boolean;
}

export interface SaveSiteProductResult {
  errorMessage: string | null;
  detectedMissingItemCodeCol: boolean;
}

export async function saveSiteProduct(
  input: SaveSiteProductInput
): Promise<SaveSiteProductResult> {
  let includeItemCodeCol = !input.missingItemCodeCol;
  let includeGalleryCol = true;
  let detectedMissingItemCodeCol = input.missingItemCodeCol;
  let lastError: { message: string; code?: string } | null = null;

  for (let attempt = 0; attempt < 3; attempt++) {
    const payload: Record<string, unknown> = {
      ...input.basePayload,
      description: embedProductMetadataInDescription(input.cleanDescription, {
        itemCode: includeItemCodeCol ? '' : input.normalizedCode,
        extraGalleryUrls: includeGalleryCol ? [] : input.extraGallery,
      }),
    };
    if (includeItemCodeCol) {
      payload.item_code = input.normalizedCode;
    }
    if (includeGalleryCol) {
      payload.gallery_urls = input.normalizedGallery;
    }

    const res = input.id
      ? await supabase.from('site_products').update(payload).eq('id', input.id)
      : await supabase.from('site_products').insert(payload);

    if (!res.error) {
      lastError = null;
      break;
    }

    lastError = res.error;
    let retried = false;
    if (includeItemCodeCol && isMissingItemCodeColumnError(res.error)) {
      includeItemCodeCol = false;
      detectedMissingItemCodeCol = true;
      retried = true;
    }
    if (includeGalleryCol && isMissingGalleryUrlsColumnError(res.error)) {
      includeGalleryCol = false;
      retried = true;
    }
    if (!retried) break;
  }

  return {
    errorMessage: lastError ? `Erro ao salvar item: ${lastError.message}` : null,
    detectedMissingItemCodeCol,
  };
}

export async function toggleSiteProductField(
  id: string,
  field: 'featured' | 'active',
  nextValue: boolean
): Promise<string | null> {
  const { error } = await supabase
    .from('site_products')
    .update({ [field]: nextValue, updated_at: new Date().toISOString() })
    .eq('id', id);
  return error ? error.message : null;
}

export async function deleteSiteProduct(id: string): Promise<string | null> {
  const { error } = await supabase.from('site_products').delete().eq('id', id);
  return error ? error.message : null;
}

export async function seedSiteCatalog(
  seedItems: ReadonlyArray<Record<string, unknown>>,
  onProgress?: (importedCount: number, totalCount: number) => void
): Promise<string | null> {
  const BATCH = 50;
  for (let i = 0; i < seedItems.length; i += BATCH) {
    const slice = seedItems.slice(i, i + BATCH);
    onProgress?.(Math.min(i + BATCH, seedItems.length), seedItems.length);
    const { error } = await supabase.from('site_products').upsert(slice, { onConflict: 'slug' });
    if (error) {
      return `Erro ao importar catálogo inicial: ${error.message}`;
    }
  }
  return null;
}
