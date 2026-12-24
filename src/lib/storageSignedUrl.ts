import { supabase } from './supabase';

export const PRIVATE_STORAGE_BUCKETS = new Set([
  'comprovantes',
  'service-order-attachments',
  'expenses-attachments',
  'technician-payments',
]);

const DEFAULT_SIGNED_URL_TTL_SECONDS = 3600;

/**
 * Extracts `{ bucket, path }` from either a full Supabase Storage URL
 * (`.../storage/v1/object/public/<bucket>/<path>` or `/sign/<bucket>/<path>`)
 * or a `bucket:path` reference.
 */
export function parsePrivateStorageRef(
  rawUrlOrPath: string | null | undefined,
  fallbackBucket?: string
): { bucket: string; path: string } | null {
  const raw = (rawUrlOrPath ?? '').trim();
  if (!raw) return null;

  const match = raw.match(/\/storage\/v1\/object\/(?:public|authenticated|sign)\/([^/]+)\/([^?]+)/i);
  if (match) {
    const bucket = decodeURIComponent(match[1]);
    const path = decodeURIComponent(match[2]);
    if (PRIVATE_STORAGE_BUCKETS.has(bucket)) {
      return { bucket, path };
    }
    return null;
  }

  if (fallbackBucket && PRIVATE_STORAGE_BUCKETS.has(fallbackBucket) && !/^https?:\/\//i.test(raw)) {
    return { bucket: fallbackBucket, path: raw.replace(/^\/+/, '') };
  }

  return null;
}

/**
 * Resolves a signed URL (with expiration) for private buckets (`comprovantes`,
 * `service-order-attachments`, `expenses-attachments`).
 * Public URLs from other buckets are returned unchanged.
 */
export async function resolveStorageSignedUrl(
  rawUrlOrPath: string | null | undefined,
  fallbackBucket?: string,
  expiresInSeconds = DEFAULT_SIGNED_URL_TTL_SECONDS
): Promise<string> {
  const raw = (rawUrlOrPath ?? '').trim();
  if (!raw) return '';

  const ref = parsePrivateStorageRef(raw, fallbackBucket);
  if (!ref) return raw;

  const { data, error } = await supabase.storage
    .from(ref.bucket)
    .createSignedUrl(ref.path, expiresInSeconds);

  if (error || !data?.signedUrl) {
    return raw;
  }
  return data.signedUrl;
}
