-- Reflect installed PK/FK metadata. Run with psql -qAt after migrations.
SELECT 'erDiagram';
WITH relations AS (
  SELECT c.oid,c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname='public' AND c.relkind IN ('r','p')
    AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid='pg_class'::regclass AND d.objid=c.oid AND d.deptype='e')
)
SELECT '  ' || relname FROM relations ORDER BY relname COLLATE "C";
WITH links AS (
 SELECT src.relname AS child, dst.relname AS parent, f.conname,
        (SELECT string_agg(att.attname, ',' ORDER BY part.pos)
           FROM unnest(f.conkey) WITH ORDINALITY part(num,pos)
           JOIN pg_attribute att ON att.attrelid=src.oid AND att.attnum=part.num) AS cols,
        (SELECT bool_and(att.attnotnull)
           FROM unnest(f.conkey) part(num)
           JOIN pg_attribute att ON att.attrelid=src.oid AND att.attnum=part.num) AS mandatory
 FROM pg_constraint f JOIN pg_class src ON src.oid=f.conrelid JOIN pg_class dst ON dst.oid=f.confrelid
 WHERE f.contype='f' AND src.relnamespace='public'::regnamespace AND dst.relnamespace='public'::regnamespace
)
SELECT '  ' || parent || CASE WHEN mandatory THEN ' ||' ELSE ' |o' END || '..o{ ' || child || ' : "' || cols || '"'
FROM links ORDER BY parent COLLATE "C",child COLLATE "C",cols COLLATE "C";
