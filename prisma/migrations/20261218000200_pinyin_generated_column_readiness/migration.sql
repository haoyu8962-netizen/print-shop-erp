-- 首次迁移时没有拼音扩展的数据库，拼音搜索列是普通空列，以后补装扩展也不会自动填充。
-- 提供可重复执行的转换函数，并让搜索预检核对拼音列确实由扩展自动生成。
BEGIN;

-- 返回本次转换的表。须由表的所有者执行；已经自动生成的表保持不变。
-- 表达式与首次安装时一致。普通列从未写入业务数据，重建不会丢失资料。
CREATE FUNCTION app_ops.ensure_pinyin_search_columns()
RETURNS text[]
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  target record;
  converted text[] := ARRAY[]::text[];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_pinyin') THEN
    RAISE EXCEPTION '尚未安装 pg_pinyin 扩展，请先执行 CREATE EXTENSION pg_pinyin';
  END IF;

  FOR target IN
    SELECT *
    FROM (VALUES
      (
        1, 'Order',
        $expr$lower(regexp_replace(%1$s, '[^[:alnum:]]+', '', 'g'))$expr$,
        $expr$lower(regexp_replace(regexp_replace(%1$s, '\|([[:alpha:]])[[:alpha:]]*\|', '\1', 'g'), '[^[:alnum:]]+', '', 'g'))$expr$,
        $expr$public.pinyin_char_romanize(COALESCE("orderNo", '') || ' ' || COALESCE("customerRef", '') || ' ' || COALESCE("receiverName", '') || ' ' || COALESCE("receiverPhone", '') || ' ' || COALESCE("trackingNo", '') || ' ' || COALESCE("expressCode", ''))$expr$
      ),
      (
        2, 'Product',
        $expr$lower(regexp_replace(%1$s, '[^[:alnum:]]+', '', 'g'))$expr$,
        $expr$lower(regexp_replace(regexp_replace(%1$s, '\|([[:alpha:]])[[:alpha:]]*\|', '\1', 'g'), '[^[:alnum:]]+', '', 'g'))$expr$,
        $expr$public.pinyin_char_romanize(COALESCE("code"::text, '') || ' ' || COALESCE("name", '') || ' ' || COALESCE("specification", '') || ' ' || COALESCE("paperType", ''))$expr$
      ),
      (
        3, 'Material',
        $expr$lower(regexp_replace(%1$s, '[^[:alnum:]]+', '', 'g'))$expr$,
        $expr$lower(regexp_replace(regexp_replace(%1$s, '\|([[:alpha:]])[[:alpha:]]*\|', '\1', 'g'), '[^[:alnum:]]+', '', 'g'))$expr$,
        $expr$public.pinyin_char_romanize(COALESCE("code"::text, '') || ' ' || COALESCE("name", '') || ' ' || COALESCE("specification", '') || ' ' || COALESCE("unit", ''))$expr$
      ),
      (
        4, 'Party',
        $expr$regexp_replace(lower(%1$s), '[^a-z0-9]+', '', 'g')$expr$,
        $expr$regexp_replace(lower(regexp_replace(%1$s, '(^|\|)([a-z])[a-z]*', '\2', 'g')), '[^a-z0-9]+', '', 'g')$expr$,
        $expr$public.pinyin_char_romanize(COALESCE("code"::text, '') || ' ' || COALESCE("name", '') || ' ' || COALESCE("shortName", ''))$expr$
      )
    ) AS source(position, table_name, full_template, initials_template, romanized)
    ORDER BY position
  LOOP
    CONTINUE WHEN (
      SELECT count(*) = 2
      FROM pg_attribute
      WHERE attrelid = format('public.%I', target.table_name)::regclass
        AND attname IN ('searchPinyin', 'searchPinyinInitials')
        AND NOT attisdropped
        AND attgenerated = 's'
    );

    EXECUTE format(
      'ALTER TABLE public.%I DROP COLUMN IF EXISTS "searchPinyin", DROP COLUMN IF EXISTS "searchPinyinInitials"',
      target.table_name
    );
    EXECUTE format(
      'ALTER TABLE public.%I ADD COLUMN "searchPinyin" text GENERATED ALWAYS AS (%s) STORED, ADD COLUMN "searchPinyinInitials" text GENERATED ALWAYS AS (%s) STORED',
      target.table_name,
      format(target.full_template, target.romanized),
      format(target.initials_template, target.romanized)
    );
    EXECUTE format(
      'CREATE INDEX %I ON public.%I USING gin ("searchPinyin" gin_trgm_ops)',
      target.table_name || '_searchPinyin_trgm_idx', target.table_name
    );
    EXECUTE format(
      'CREATE INDEX %I ON public.%I USING gin ("searchPinyinInitials" gin_trgm_ops)',
      target.table_name || '_searchPinyinInitials_trgm_idx', target.table_name
    );
    converted := converted || target.table_name;
  END LOOP;

  RETURN converted;
END
$$;

REVOKE ALL ON FUNCTION app_ops.ensure_pinyin_search_columns() FROM PUBLIC;

-- 扩展已经补装的数据库在本次升级中直接转换；没有扩展的保持原样，装好扩展后再执行上面的函数。
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_pinyin') THEN
    PERFORM app_ops.ensure_pinyin_search_columns();
  END IF;
END
$$;

ALTER TABLE app_ops.search_surface_candidate
  ADD COLUMN required_pinyin_columns text[] NOT NULL DEFAULT ARRAY[]::text[];

UPDATE app_ops.search_surface_candidate
SET required_pinyin_columns = CASE surface_key
      WHEN 'order-search-v1' THEN ARRAY['Order.searchPinyin', 'Order.searchPinyinInitials']
      WHEN 'product-search-v1' THEN ARRAY['Product.searchPinyin', 'Product.searchPinyinInitials']
      ELSE ARRAY['Material.searchPinyin', 'Material.searchPinyinInitials']
    END,
    updated_at = now()
WHERE surface_key IN ('order-search-v1', 'product-search-v1', 'material-search-v1');

CREATE OR REPLACE VIEW app_ops.search_index_readiness AS
SELECT
  c.surface_key,
  c.route_path,
  c.business_area,
  c.sample_query,
  c.required_extensions,
  c.optional_extensions,
  c.required_indexes,
  c.optional_indexes,
  missing_required_extensions.items AS missing_required_extensions,
  missing_optional_extensions.items AS missing_optional_extensions,
  missing_required_indexes.items AS missing_required_indexes,
  missing_optional_indexes.items AS missing_optional_indexes,
  (
    cardinality(missing_required_extensions.items) = 0
    AND cardinality(missing_required_indexes.items) = 0
    AND cardinality(missing_pinyin_columns.items) = 0
  ) AS ready_for_search,
  ARRAY(
    SELECT 'required_extension_not_installed:' || ext
    FROM unnest(missing_required_extensions.items) AS ext
    UNION ALL
    SELECT 'required_index_missing_or_invalid:' || idx
    FROM unnest(missing_required_indexes.items) AS idx
    UNION ALL
    SELECT 'pinyin_column_not_generated:' || col
    FROM unnest(missing_pinyin_columns.items) AS col
  ) AS blockers,
  c.explain_sql,
  c.priority,
  c.rationale,
  missing_pinyin_columns.items AS missing_pinyin_columns
FROM app_ops.search_surface_candidate c
CROSS JOIN LATERAL (
  SELECT COALESCE(array_agg(ext ORDER BY ext), ARRAY[]::text[]) AS items
  FROM unnest(c.required_extensions) AS ext
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_extension WHERE extname = ext
  )
) AS missing_required_extensions
CROSS JOIN LATERAL (
  SELECT COALESCE(array_agg(ext ORDER BY ext), ARRAY[]::text[]) AS items
  FROM unnest(c.optional_extensions) AS ext
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_extension WHERE extname = ext
  )
) AS missing_optional_extensions
CROSS JOIN LATERAL (
  SELECT COALESCE(array_agg(idx ORDER BY idx), ARRAY[]::text[]) AS items
  FROM unnest(c.required_indexes) AS idx
  WHERE NOT EXISTS (
    SELECT 1
    FROM pg_index AS pi
    WHERE
      pi.indexrelid = to_regclass(idx)
      AND pi.indisready
      AND pi.indisvalid
      AND pi.indislive
  )
) AS missing_required_indexes
CROSS JOIN LATERAL (
  SELECT COALESCE(array_agg(idx ORDER BY idx), ARRAY[]::text[]) AS items
  FROM unnest(c.optional_indexes) AS idx
  WHERE NOT EXISTS (
    SELECT 1
    FROM pg_index AS pi
    WHERE
      pi.indexrelid = to_regclass(idx)
      AND pi.indisready
      AND pi.indisvalid
      AND pi.indislive
  )
) AS missing_optional_indexes
CROSS JOIN LATERAL (
  -- 普通列即使有索引也没有拼音内容，只有由扩展函数自动生成的列才算就绪。
  SELECT COALESCE(array_agg(col ORDER BY col), ARRAY[]::text[]) AS items
  FROM unnest(c.required_pinyin_columns) AS col
  WHERE NOT EXISTS (
    SELECT 1
    FROM pg_attribute AS a
    JOIN pg_attrdef AS d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE
      a.attrelid = to_regclass(format('public.%I', split_part(col, '.', 1)))
      AND a.attname = split_part(col, '.', 2)
      AND NOT a.attisdropped
      AND a.attgenerated = 's'
      AND pg_get_expr(d.adbin, d.adrelid) LIKE '%pinyin_char_romanize(%'
  )
) AS missing_pinyin_columns;

COMMIT;
