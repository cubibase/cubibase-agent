import { readFileSync } from 'node:fs';
import { Client, type ClientConfig } from 'pg';

/**
 * The developer's own PostgreSQL database, read from this computer. Its
 * address and password stay here: CubiBase only receives table definitions
 * and data files.
 */

export interface SourceColumn {
  name: string;
  /** pg_type name; of the element for arrays, of the base type for domains. */
  type: string;
  typeSchema: string;
  /** e = enum, b = base, c = composite, r = range... */
  kind: string;
  typmod: number;
  array: boolean;
  domain: string | null;
  notNull: boolean;
  default: string | null;
  identity: boolean;
  generated: boolean;
}

export interface SourceForeignKey {
  name: string;
  columns: string[];
  schema: string;
  table: string;
  references: string[];
  onDelete: string;
  onUpdate: string;
}

export interface SourceIndex {
  name: string;
  method: string;
  unique: boolean;
  /** Reason it cannot be described by columns alone. */
  special: string | null;
  included: boolean;
  columns: Array<{ column: string; desc: boolean; nullsFirst: boolean }>;
}

export interface SourceTable {
  schema: string;
  name: string;
  partitioned: boolean;
  /** Rows of child tables would be counted twice without ONLY. */
  inherited: boolean;
  estimatedRows: number;
  bytes: number;
  columns: SourceColumn[];
  primaryKey: string[];
  unique: Array<{ name: string; columns: string[] }>;
  foreignKeys: SourceForeignKey[];
  indexes: SourceIndex[];
}

export interface SourceEnum {
  schema: string;
  name: string;
  labels: string[];
}

export interface SourceDatabase {
  version: string;
  tables: SourceTable[];
  enums: SourceEnum[];
  /** Objects an import does not carry over. */
  others: Array<{ kind: string; name: string }>;
}

export interface SourceOptions {
  url: string;
  caFile?: string;
  tls?: 'verify' | 'off';
}

/** Connects in one read-only snapshot. The caller ends the client. */
export async function openSource(options: SourceOptions): Promise<Client> {
  const client = new Client(sourceConfig(options));
  // Without a listener, a connection lost between queries ends the process.
  client.on('error', () => undefined);
  try {
    await client.connect();
  } catch (err) {
    throw new Error(explainConnection(err));
  }
  try {
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    // row_security = off: fail instead of silently exporting only the rows
    // this user may see. An empty path makes PostgreSQL qualify every name.
    await client.query(
      `SET LOCAL row_security = off; SET LOCAL search_path = pg_catalog; SET LOCAL statement_timeout = 0;
       SET LOCAL idle_in_transaction_session_timeout = 0; SET LOCAL timezone = 'UTC'; SET LOCAL datestyle = 'ISO, YMD';
       SET LOCAL intervalstyle = 'postgres'; SET LOCAL bytea_output = 'hex'; SET LOCAL extra_float_digits = 1;
       SET LOCAL lock_timeout = '10s'`,
    );
    return client;
  } catch (err) {
    await client.end().catch(() => undefined);
    throw err;
  }
}

export function sourceConfig(options: SourceOptions): ClientConfig {
  let url: URL;
  try {
    url = new URL(options.url);
  } catch {
    throw new Error('The source URL is not valid. Expected postgresql://user:password@host:5432/database');
  }
  if (!/^postgres(ql)?:$/.test(url.protocol)) throw new Error('The source URL must start with postgresql://');
  // TLS is decided here. sslmode=require and the like do not check who answers.
  const mode = url.searchParams.get('sslmode');
  const root = url.searchParams.get('sslrootcert');
  for (const key of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'ssl', 'schema', 'connection_limit', 'pgbouncer', 'pool_timeout', 'uselibpqcompat']) {
    url.searchParams.delete(key);
  }
  const host = decodeURIComponent(url.hostname).replace(/^\[|\]$/g, '');
  const local = ['localhost', '127.0.0.1', '::1', ''].includes(host) || (url.searchParams.get('host') ?? '').startsWith('/');
  const off = options.tls === 'off' || (options.tls === undefined && local && (mode === null || mode === 'disable' || mode === 'prefer'));
  const caFile = options.caFile ?? (root && root !== 'system' ? root : undefined);
  return {
    connectionString: url.toString(),
    application_name: 'cubibase-import',
    connectionTimeoutMillis: 15_000,
    client_encoding: 'UTF8',
    ssl: off ? false : { rejectUnauthorized: true, ...(caFile ? { ca: readFileSync(caFile, 'utf8') } : {}) },
  };
}

function explainConnection(err: unknown): string {
  const error = err as { code?: string; message?: string };
  const message = error.message ?? 'unknown error';
  if (/certificate|self.signed|issuer|altnames/i.test(`${error.code ?? ''} ${message}`)) {
    return `The source server's certificate could not be verified (${error.code ?? message}). Download your provider's CA certificate and pass it with --ca-file <pem file>.`;
  }
  if (/does not support SSL/i.test(message)) {
    return 'The source server does not offer TLS. On a private network or through an SSH tunnel, add --tls off.';
  }
  return `Could not connect to the source database: ${message}`;
}

const USER_SCHEMA = `n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'`;
const notFromExtension = (catalog: string, oid: string) =>
  `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = '${catalog}'::regclass AND d.objid = ${oid} AND d.deptype = 'e')`;

export async function readSource(client: Client, schemas?: string[]): Promise<SourceDatabase> {
  const version = await client.query<{ number: string; name: string }>(
    `SELECT current_setting('server_version_num') AS number, current_setting('server_version') AS name`,
  );
  if (Number(version.rows[0]!.number) < 120000) {
    throw new Error(`The source is PostgreSQL ${version.rows[0]!.name}. Imports need PostgreSQL 12 or newer.`);
  }
  const filter = schemas?.length ? schemas : null;
  if (filter) {
    const known = await client.query<{ name: string }>(`SELECT nspname AS name FROM pg_namespace WHERE nspname = ANY ($1)`, [filter]);
    const missing = filter.filter((name) => !known.rows.some((row) => row.name === name));
    if (missing.length > 0) throw new Error(`The source has no schema named ${missing.join(', ')}`);
  }
  const inScope = `${USER_SCHEMA} AND ($1::text[] IS NULL OR n.nspname = ANY ($1))`;

  const tables = await client.query<{
    oid: string; schema: string; name: string; partitioned: boolean; inherited: boolean; rows: string; bytes: string;
  }>(
    `SELECT c.oid::text, n.nspname AS schema, c.relname AS name, c.relkind = 'p' AS partitioned,
            c.relkind = 'r' AND EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhparent = c.oid) AS inherited,
            CASE WHEN c.relkind = 'p' THEN
              (SELECT COALESCE(sum(GREATEST(p.reltuples, 0)), 0) FROM pg_partition_tree(c.oid) t JOIN pg_class p ON p.oid = t.relid WHERE t.isleaf)
              ELSE GREATEST(c.reltuples, 0) END::bigint::text AS rows,
            CASE WHEN c.relkind = 'p' THEN
              (SELECT COALESCE(sum(pg_table_size(t.relid)), 0) FROM pg_partition_tree(c.oid) t WHERE t.isleaf)
              ELSE pg_table_size(c.oid) END::text AS bytes
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND c.relpersistence <> 't' AND ${inScope}
       AND ${notFromExtension('pg_class', 'c.oid')}
     ORDER BY n.nspname, c.relname`,
    [filter],
  );
  const oids = tables.rows.map((row) => row.oid);
  const byOid = new Map<string, SourceTable>(
    tables.rows.map((row) => [
      row.oid,
      {
        schema: row.schema, name: row.name, partitioned: row.partitioned, inherited: row.inherited,
        estimatedRows: Number(row.rows), bytes: Number(row.bytes),
        columns: [], primaryKey: [], unique: [], foreignKeys: [], indexes: [],
      },
    ]),
  );

  const columns = await client.query<SourceColumn & { oid: string }>(
    `WITH RECURSIVE base AS (
       SELECT a.attrelid, a.attnum, a.atttypid AS typid, a.atttypmod AS typmod, false AS is_array, NULL::text COLLATE "C" AS domain
       FROM pg_attribute a WHERE a.attrelid = ANY ($1::oid[]) AND a.attnum > 0 AND NOT a.attisdropped
       UNION ALL
       SELECT b.attrelid, b.attnum,
              CASE t.typtype WHEN 'd' THEN t.typbasetype ELSE t.typelem END,
              CASE WHEN t.typtype = 'd' AND b.typmod = -1 THEN t.typtypmod ELSE b.typmod END,
              b.is_array OR t.typtype <> 'd',
              COALESCE(b.domain, CASE WHEN t.typtype = 'd' THEN t.typname::text END)
       FROM base b JOIN pg_type t ON t.oid = b.typid
       WHERE t.typtype = 'd' OR (t.typcategory = 'A' AND t.typelem <> 0)
     )
     SELECT a.attrelid::text AS oid, a.attname AS name, t.typname AS type, tn.nspname AS "typeSchema", t.typtype AS kind,
            b.typmod, b.is_array AS "array", b.domain, a.attnotnull AS "notNull",
            CASE WHEN a.attgenerated = '' THEN pg_get_expr(d.adbin, d.adrelid) END AS "default",
            a.attidentity <> '' AS identity, a.attgenerated <> '' AS generated
     FROM pg_attribute a
     JOIN base b ON b.attrelid = a.attrelid AND b.attnum = a.attnum
     JOIN pg_type t ON t.oid = b.typid AND t.typtype <> 'd' AND NOT (t.typcategory = 'A' AND t.typelem <> 0)
     JOIN pg_namespace tn ON tn.oid = t.typnamespace
     LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     ORDER BY a.attrelid, a.attnum`,
    [oids],
  );
  for (const { oid, ...column } of columns.rows) byOid.get(oid)!.columns.push(column);

  const names = (relation: string, keys: string) =>
    `(SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(${keys}) WITH ORDINALITY k(num, ord)
      JOIN pg_attribute a ON a.attrelid = ${relation} AND a.attnum = k.num)`;
  const constraints = await client.query<{
    oid: string; type: string; name: string; columns: string[]; schema: string | null; table: string | null;
    references: string[] | null; del: string; upd: string;
  }>(
    `SELECT c.conrelid::text AS oid, c.contype AS type, c.conname AS name, ${names('c.conrelid', 'c.conkey')} AS columns,
            fn.nspname AS schema, f.relname AS "table", ${names('c.confrelid', 'c.confkey')} AS "references",
            c.confdeltype AS del, c.confupdtype AS upd
     FROM pg_constraint c
     LEFT JOIN pg_class f ON f.oid = c.confrelid LEFT JOIN pg_namespace fn ON fn.oid = f.relnamespace
     WHERE c.conrelid = ANY ($1::oid[]) AND c.contype IN ('p', 'u', 'f', 'c', 'x')
     ORDER BY c.conrelid, c.conname`,
    [oids],
  );
  const others: SourceDatabase['others'] = [];
  for (const row of constraints.rows) {
    const table = byOid.get(row.oid)!;
    if (row.type === 'p') table.primaryKey = row.columns;
    else if (row.type === 'u') table.unique.push({ name: row.name, columns: row.columns });
    else if (row.type === 'f') {
      table.foreignKeys.push({
        name: row.name, columns: row.columns, schema: row.schema!, table: row.table!, references: row.references!,
        onDelete: row.del, onUpdate: row.upd,
      });
    } else {
      others.push({
        kind: row.type === 'c' ? 'check constraint' : 'exclusion constraint',
        name: `${table.schema}.${table.name}.${row.name}`,
      });
    }
  }

  const indexes = await client.query<{
    oid: string; name: string; method: string; unique: boolean; partial: boolean; expression: boolean; opclass: boolean;
    valid: boolean; keys: number; total: number; columns: Array<string | null>; options: number[];
  }>(
    `SELECT i.indrelid::text AS oid, c.relname AS name, am.amname AS method, i.indisunique AS "unique",
            i.indpred IS NOT NULL AS partial, i.indexprs IS NOT NULL AS expression, i.indisvalid AS valid,
            EXISTS (SELECT 1 FROM unnest(i.indclass) o JOIN pg_opclass oc ON oc.oid = o WHERE NOT oc.opcdefault) AS opclass,
            i.indnkeyatts AS keys, i.indnatts AS total,
            (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(i.indkey) WITH ORDINALITY k(num, ord)
             LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.num AND k.num <> 0) AS columns,
            (SELECT array_agg(o.opt::int ORDER BY o.ord) FROM unnest(i.indoption) WITH ORDINALITY o(opt, ord)) AS options
     FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_am am ON am.oid = c.relam
     WHERE i.indrelid = ANY ($1::oid[]) AND NOT i.indisprimary
       AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid AND k.contype IN ('p', 'u', 'x'))
     ORDER BY i.indrelid, c.relname`,
    [oids],
  );
  for (const row of indexes.rows) {
    const special = row.partial ? 'it covers only some rows (WHERE)'
      : row.expression ? 'it is built on an expression'
        : row.opclass ? 'it uses a special operator class'
          : !row.valid ? 'it is invalid in the source' : null;
    byOid.get(row.oid)!.indexes.push({
      name: row.name, method: row.method, unique: row.unique, special, included: row.total > row.keys,
      columns: special ? [] : row.columns.slice(0, row.keys).map((column, index) => ({
        column: column!, desc: (row.options[index]! & 1) !== 0, nullsFirst: (row.options[index]! & 2) !== 0,
      })),
    });
  }

  const enums = await client.query<SourceEnum & { oid: string }>(
    `SELECT t.oid::text, n.nspname AS schema, t.typname AS name,
            (SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid) AS labels
     FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE t.typtype = 'e' AND ${USER_SCHEMA} ORDER BY n.nspname, t.typname`,
  );
  // Types of other schemas come along only when an imported table uses them.
  const used = new Set([...byOid.values()].flatMap((table) => table.columns.map((column) => `${column.typeSchema}.${column.type}`)));

  const objects = await client.query<{ kind: string; name: string }>(
    `SELECT CASE p.prokind WHEN 'p' THEN 'procedure' WHEN 'a' THEN 'aggregate' ELSE 'function' END AS kind, n.nspname || '.' || p.proname AS name
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE ${inScope} AND ${notFromExtension('pg_proc', 'p.oid')}
     UNION ALL SELECT CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' ELSE 'foreign table' END, n.nspname || '.' || c.relname
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('v', 'm', 'f') AND ${inScope} AND ${notFromExtension('pg_class', 'c.oid')}
     UNION ALL SELECT 'trigger', n.nspname || '.' || c.relname || '.' || t.tgname
       FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE NOT t.tgisinternal AND NOT c.relispartition AND ${inScope}
     UNION ALL SELECT 'access policy', n.nspname || '.' || c.relname || '.' || p.polname
       FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${inScope}
     UNION ALL SELECT 'extension', e.extname FROM pg_extension e WHERE e.extname <> 'plpgsql'
     ORDER BY 1, 2`,
    [filter],
  );

  return {
    version: version.rows[0]!.name,
    tables: [...byOid.values()],
    enums: enums.rows
      .filter((row) => !filter || filter.includes(row.schema) || used.has(`${row.schema}.${row.name}`))
      .map(({ schema, name, labels }) => ({ schema, name, labels: labels ?? [] })),
    others: [...others, ...objects.rows],
  };
}

export function quoteName(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}
