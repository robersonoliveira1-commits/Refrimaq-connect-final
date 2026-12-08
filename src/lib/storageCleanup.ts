import { supabase } from './supabase';

export interface StorageObjectRef {
  bucket: string;
  path: string;
}

const MANAGED_BUCKETS = new Set([
  'used-items-photos',
  'product-photos',
  'service-order-attachments',
  'comprovantes',
  'expenses-attachments',
]);

/**
 * Extracts `{ bucket, path }` from any Supabase Storage URL
 * (`/storage/v1/object/(public|authenticated|sign)/<bucket>/<path>`).
 * Returns `null` for external URLs or static site paths (e.g. `/media/products/...`).
 */
export function parseSupabaseStorageUrl(rawUrl: string | null | undefined): StorageObjectRef | null {
  const raw = (rawUrl ?? '').trim();
  if (!raw) return null;

  const match = raw.match(/\/storage\/v1\/object\/(?:public|authenticated|sign)\/([^/]+)\/([^?]+)/i);
  if (!match) return null;

  const bucket = decodeURIComponent(match[1]);
  const path = decodeURIComponent(match[2]).replace(/^\/+/, '');
  if (!bucket || !path || !MANAGED_BUCKETS.has(bucket)) return null;

  return { bucket, path };
}

/**
 * Checks whether a storage path is still referenced by ANY database record.
 * Fail-closed: if any check query errors, returns `true` so we NEVER delete a file in doubt.
 */
export async function isStoragePathStillReferenced(bucket: string, path: string): Promise<boolean> {
  const likePattern = `%${path}%`;

  try {
    if (bucket === 'service-order-attachments') {
      const { count, error } = await supabase
        .from('service_order_attachments')
        .select('id', { count: 'exact', head: true })
        .ilike('photo_url', likePattern);
      if (error) return true;
      return (count ?? 0) > 0;
    }

    if (bucket === 'comprovantes') {
      const { count, error } = await supabase
        .from('contacts')
        .select('id', { count: 'exact', head: true })
        .ilike('comprovante_url', likePattern);
      if (error) return true;
      return (count ?? 0) > 0;
    }

    if (bucket === 'used-items-photos' || bucket === 'product-photos') {
      // Check site_products (image_url and description fallback tag)
      const [siteProdImg, siteProdDesc, siteBannersDesktop, siteBannersMobile, prodDesc, usedItemsRes] =
        await Promise.all([
          supabase
            .from('site_products')
            .select('id', { count: 'exact', head: true })
            .ilike('image_url', likePattern),
          supabase
            .from('site_products')
            .select('id', { count: 'exact', head: true })
            .ilike('description', likePattern),
          supabase
            .from('site_banners')
            .select('id', { count: 'exact', head: true })
            .ilike('desktop_image_url', likePattern),
          supabase
            .from('site_banners')
            .select('id', { count: 'exact', head: true })
            .ilike('mobile_image_url', likePattern),
          supabase
            .from('products')
            .select('id', { count: 'exact', head: true })
            .ilike('description', likePattern),
          supabase
            .from('used_items')
            .select('id, photos'),
        ]);

      if (
        siteProdImg.error ||
        siteProdDesc.error ||
        siteBannersDesktop.error ||
        siteBannersMobile.error ||
        prodDesc.error ||
        usedItemsRes.error
      ) {
        return true;
      }

      if (
        (siteProdImg.count ?? 0) > 0 ||
        (siteProdDesc.count ?? 0) > 0 ||
        (siteBannersDesktop.count ?? 0) > 0 ||
        (siteBannersMobile.count ?? 0) > 0 ||
        (prodDesc.count ?? 0) > 0
      ) {
        return true;
      }

      // Check used_items.photos array
      const usedRows = (usedItemsRes.data ?? []) as Array<{ photos?: string[] | null }>;
      if (usedRows.some((r) => Array.isArray(r.photos) && r.photos.some((u) => typeof u === 'string' && u.includes(path)))) {
        return true;
      }

      // Check site_products.gallery_urls if column exists
      const { data: spGallery, error: spGalleryErr } = await supabase
        .from('site_products')
        .select('id, gallery_urls');
      if (!spGalleryErr && Array.isArray(spGallery)) {
        const rows = spGallery as Array<{ gallery_urls?: string[] | null }>;
        if (rows.some((r) => Array.isArray(r.gallery_urls) && r.gallery_urls.some((u) => typeof u === 'string' && u.includes(path)))) {
          return true;
        }
      }

      // Check products.photo_url if column exists
      const { count: prodPhotoCount, error: prodPhotoErr } = await supabase
        .from('products')
        .select('id', { count: 'exact', head: true })
        .ilike('photo_url', likePattern);
      if (!prodPhotoErr && (prodPhotoCount ?? 0) > 0) {
        return true;
      }

      return false;
    }

    // Unknown/unhandled bucket: fail-closed (never delete)
    return true;
  } catch {
    return true;
  }
}

/**
 * Safely deletes a storage object ONLY after confirming no database record references it.
 */
export async function removeStorageFileIfUnused(rawUrl: string | null | undefined): Promise<boolean> {
  const ref = parseSupabaseStorageUrl(rawUrl);
  if (!ref) return false;

  const stillUsed = await isStoragePathStillReferenced(ref.bucket, ref.path);
  if (stillUsed) return false;

  const { error } = await supabase.storage.from(ref.bucket).remove([ref.path]);
  return !error;
}

/**
 * Safely deletes a list of old/removed URLs, skipping duplicates and any still-referenced files.
 */
export async function removeStorageFilesIfUnused(urls: Array<string | null | undefined>): Promise<void> {
  const unique = Array.from(new Set(urls.map((u) => (u ?? '').trim()).filter(Boolean)));
  for (const url of unique) {
    await removeStorageFileIfUnused(url);
  }
}
