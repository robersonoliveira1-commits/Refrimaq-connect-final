-- =============================================================================
-- FASE 0 (UNIFICADO): 1 ÚNICO RESULTADO COM TODAS AS 5 AUDITORIAS
-- =============================================================================
-- Cole tudo no Supabase SQL Editor, clique em Run e clique em "Export -> Copy"
-- (ou cole o resultado aqui). 100% somente leitura.
-- =============================================================================
WITH
  s1_tabelas AS (
    SELECT '1_TABELAS' AS secao, table_name AS item, '' AS detalhe
    FROM information_schema.tables
    WHERE table_schema = 'public'
  ),
  s2_policies_anon AS (
    SELECT '2_POLICIES_ANON' AS secao, tablename || '.' || policyname AS item, cmd || ' | roles=' || array_to_string(roles, ',') AS detalhe
    FROM pg_policies
    WHERE schemaname = 'public' AND 'anon' = ANY(roles)
  ),
  s3_papeis AS (
    SELECT '3_USUARIOS_PAPEIS' AS secao, COALESCE(full_name, email, id::text) AS item, 'role=' || COALESCE(role, 'NULL') || ' | active=' || COALESCE(active::text, 'NULL') AS detalhe
    FROM public.user_profiles
  ),
  s4_duplicados AS (
    SELECT
      '4_DOC_DUPLICADO' AS secao,
      'doc_final_' || right(regexp_replace(COALESCE(document, ''), '\D', '', 'g'), 4) AS item,
      'qtd=' || COUNT(*)::text || ' | ids=' || array_to_string(array_agg(id::text ORDER BY created_at), ', ') AS detalhe
    FROM public.customers
    WHERE regexp_replace(COALESCE(document, ''), '\D', '', 'g') <> ''
    GROUP BY regexp_replace(COALESCE(document, ''), '\D', '', 'g')
    HAVING COUNT(*) > 1
  ),
  s5_buckets AS (
    SELECT '5_STORAGE_BUCKETS' AS secao, name AS item, 'public=' || public::text AS detalhe
    FROM storage.buckets
  )
SELECT * FROM s1_tabelas
UNION ALL SELECT * FROM s2_policies_anon
UNION ALL SELECT * FROM s3_papeis
UNION ALL SELECT * FROM s4_duplicados
UNION ALL SELECT * FROM s5_buckets
ORDER BY secao, item;
