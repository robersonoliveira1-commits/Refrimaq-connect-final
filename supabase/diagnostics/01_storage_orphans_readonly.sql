-- =============================================================================
-- DIAGNÓSTICO SOMENTE LEITURA: ARQUIVOS ÓRFÃOS NO SUPABASE STORAGE
-- =============================================================================
-- Lista todos os arquivos em storage.objects que NÃO estão referenciados
-- em nenhuma tabela do banco (site_products, site_banners, products,
-- used_items, service_order_attachments, contacts), com bucket, caminho e tamanho.
-- NÃO APAGA NADA — somente leitura para revisão e aprovação prévia.
-- =============================================================================

WITH referenced_urls AS (
  SELECT image_url AS url FROM public.site_products WHERE COALESCE(image_url, '') <> ''
  UNION ALL
  SELECT unnest(gallery_urls) AS url FROM public.site_products WHERE gallery_urls IS NOT NULL
  UNION ALL
  SELECT description AS url FROM public.site_products WHERE COALESCE(description, '') LIKE '%/storage/v1/object/%'
  UNION ALL
  SELECT desktop_image_url AS url FROM public.site_banners WHERE COALESCE(desktop_image_url, '') <> ''
  UNION ALL
  SELECT mobile_image_url AS url FROM public.site_banners WHERE COALESCE(mobile_image_url, '') <> ''
  UNION ALL
  SELECT description AS url FROM public.products WHERE COALESCE(description, '') LIKE '%/storage/v1/object/%'
  UNION ALL
  SELECT unnest(photos) AS url FROM public.used_items WHERE photos IS NOT NULL
  UNION ALL
  SELECT photo_url AS url FROM public.service_order_attachments WHERE COALESCE(photo_url, '') <> ''
  UNION ALL
  SELECT comprovante_url AS url FROM public.contacts WHERE COALESCE(comprovante_url, '') <> ''
),
orphans AS (
  SELECT
    o.bucket_id,
    o.name AS file_path,
    COALESCE((o.metadata->>'size')::bigint, 0) AS size_bytes,
    o.created_at
  FROM storage.objects o
  WHERE o.bucket_id IN (
    'used-items-photos',
    'product-photos',
    'service-order-attachments',
    'comprovantes',
    'expenses-attachments'
  )
    AND NOT EXISTS (
      SELECT 1
      FROM referenced_urls r
      WHERE r.url LIKE '%' || o.name || '%'
    )
)
SELECT
  bucket_id,
  file_path,
  ROUND(size_bytes / 1024.0, 1) AS size_kb,
  ROUND(size_bytes / 1024.0 / 1024.0, 3) AS size_mb,
  created_at
FROM orphans
ORDER BY size_bytes DESC, bucket_id, file_path;
