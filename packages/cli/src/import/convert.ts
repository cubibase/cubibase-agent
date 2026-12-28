import { toColumnName, uniqueName, type ColumnInput, type DatabaseImportInput, type ForeignKeyAction, type TableInput } from '@cubibasehq/client';
import { quoteName, type SourceColumn, type SourceDatabase, type SourceTable } from './source.js';

/**
 * Turns the source structure into CubiBase table definitions, and says what
 * changed on the way. Nothing is dropped silently.
 */

export interface ConvertOptions {
  /** schema=new_schema, or schema.table=new_table. */
  map?: Record<string, string>;
  /** schema.table names to leave out. */
  exclude?: string[];
  /** What to do with column types CubiBase has no match for. */
  unsupported?: 'text' | 'skip';
}

export interface Conversion {
  enums: NonNullable<DatabaseImportInput['enums']>;
  tables: Array<{
    source: string;
    /** Query of the rows, columns in definition order. */
    select: string;
    estimatedRows: number;
    bytes: number;
    definition: TableInput;
  }>;
  renamed: Array<{ kind: 'schema' | 'table' | 'column' | 'type'; from: string; to: string }>;
  converted: Array<{ object: string; detail: string }>;
  notTransferred: Array<{ kind: string; name: string; detail?: string }>;
  problems: Array<{ object: string; message: string }>;
}

const SIMPLE_TYPES: Record<string, string> = {
  bool: 'boolean', int2: 'smallint', int4: 'integer', int8: 'bigint', float4: 'real', float8: 'double', text: 'text',
  uuid: 'uuid', date: 'date', interval: 'interval', json: 'json', jsonb: 'jsonb', bytea: 'bytea', inet: 'inet',
};
/** Close enough to convert without asking; the reason goes in the report. */
const NEAR_TYPES: Record<string, { type: string; detail: string }> = {
  cidr: { type: 'inet', detail: 'cidr becomes inet' },
  citext: { type: 'text', detail: 'citext becomes text, so comparisons are case-sensitive' },
  name: { type: 'text', detail: 'name becomes text' },
  oid: { type: 'bigint', detail: 'oid becomes bigint' },
  timetz: { type: 'text', detail: 'time with time zone becomes text' },
  money: { type: 'text', detail: 'money becomes text' },
  xml: { type: 'text', detail: 'xml becomes text' },
};
const FOREIGN_KEY_ACTIONS: Record<string, ForeignKeyAction> = {
  a: 'no_action', r: 'restrict', c: 'cascade', n: 'set_null', d: 'set_default',
};
const RESERVED_SCHEMAS = new Set([
  'auth', 'vault', 'logs', 'cubibase', 'storage', 'functions', 'extensions', 'pg_catalog', 'information_schema', 'pg_toast',
]);
const INTEGERS = new Set(['smallint', 'integer', 'bigint']);
const NAME_MAX = 41;

export function convert(source: SourceDatabase, options: ConvertOptions = {}): Conversion {
  const map = options.map ?? {};
  const result: Conversion = { enums: [], tables: [], renamed: [], converted: [], notTransferred: [], problems: [] };
  const excluded = new Set(options.exclude ?? []);
  const labelOf = (item: { schema: string; name: string }) => `${item.schema}.${item.name}`;
  for (const name of excluded) {
    if (!source.tables.some((table) => labelOf(table) === name)) {
      result.problems.push({ object: name, message: `--exclude ${name}: the source has no such table (use schema.table)` });
    }
  }
  const tables = source.tables.filter((table) => !excluded.has(labelOf(table)));
  const usedTypes = new Set(tables.flatMap((table) => table.columns.map((column) => `${column.typeSchema}.${column.type}`)));
  const schemasWithTables = new Set(tables.map((table) => table.schema));
  const enums = source.enums.filter((item) => usedTypes.has(labelOf(item)) || schemasWithTables.has(item.schema));

  // Names first: keys and types refer to each other.
  const schemas = new Map<string, string>();
  const takenSchemas = new Set<string>();
  for (const schema of new Set([...tables, ...enums].map((item) => item.schema))) {
    const mapped = map[schema];
    const name = mapped ?? (schema === 'public' ? 'public' : toColumnName(schema, NAME_MAX));
    if (!/^[a-z][a-z0-9_]{0,40}$/.test(name)) {
      result.problems.push({ object: schema, message: `--map ${schema}=${name}: use lowercase letters, numbers, and underscores` });
    }
    if (RESERVED_SCHEMAS.has(name) || name.startsWith('pg_')) {
      result.problems.push({
        object: schema,
        message: `The schema name ${name} is reserved in CubiBase. Choose another one: --map ${schema}=app_${name}`,
      });
    }
    // Two source schemas may be merged, but only when asked to.
    const target = mapped !== undefined ? name : uniqueName(name, takenSchemas, NAME_MAX);
    takenSchemas.add(target);
    schemas.set(schema, target);
    if (target !== schema) result.renamed.push({ kind: 'schema', from: schema, to: target });
  }
  const taken = new Map<string, Set<string>>();
  const takenIn = (schema: string) => taken.get(schema) ?? taken.set(schema, new Set()).get(schema)!;
  const targets = new Map<string, { schema: string; name: string }>();
  const place = (item: { schema: string; name: string }, kind: 'table' | 'type', max: number) => {
    const label = labelOf(item);
    const schema = schemas.get(item.schema)!;
    const mapped = kind === 'table' ? map[label] : undefined;
    if (mapped !== undefined && !/^[a-z][a-z0-9_]{0,40}$/.test(mapped)) {
      result.problems.push({ object: label, message: `--map ${label}=${mapped}: use lowercase letters, numbers, and underscores (41 at most)` });
    }
    const name = uniqueName(mapped ?? toColumnName(item.name, max), takenIn(schema), max);
    targets.set(`${kind}:${label}`, { schema, name });
    if (name !== item.name) result.renamed.push({ kind, from: label, to: `${schema}.${name}` });
  };
  for (const key of Object.keys(map)) {
    if (!schemas.has(key) && !tables.some((table) => labelOf(table) === key)) {
      result.problems.push({ object: key, message: `--map ${key}: the import has no such schema or table` });
    }
  }
  for (const table of tables) place(table, 'table', NAME_MAX);
  for (const item of enums) place(item, 'type', 63);

  const withSchema = (schema: string) => (schema === 'public' ? {} : { schema });
  for (const item of enums) {
    const target = targets.get(`type:${labelOf(item)}`)!;
    result.enums.push({ ...withSchema(target.schema), name: target.name, labels: item.labels });
  }

  const columnNames = new Map<string, Map<string, string>>();
  const kept = new Map<string, SourceColumn[]>();
  const inputs = new Map<string, ColumnInput[]>();
  for (const table of tables) {
    const label = labelOf(table);
    const names = new Map<string, string>();
    const takenColumns = new Set<string>();
    const columns: SourceColumn[] = [];
    const definitions: ColumnInput[] = [];
    for (const column of table.columns) {
      const input = convertColumn(column, `${label}.${column.name}`, targets, options, result);
      if (!input) continue;
      input.name = uniqueName(toColumnName(column.name), takenColumns);
      if (input.name !== column.name) {
        result.renamed.push({ kind: 'column', from: `${label}.${column.name}`, to: input.name });
      }
      names.set(column.name, input.name);
      columns.push(column);
      definitions.push(input);
    }
    if (columns.length === 0) result.problems.push({ object: label, message: `${label} has no column that can be imported. Leave it out with --exclude ${label}` });
    if (columns.length > 64) result.problems.push({ object: label, message: `${label} has ${columns.length} columns; CubiBase tables hold up to 64` });
    columnNames.set(label, names);
    kept.set(label, columns);
    inputs.set(label, definitions);
  }

  for (const table of tables) {
    const label = labelOf(table);
    const names = columnNames.get(label)!;
    const target = targets.get(`table:${label}`)!;
    const definition: TableInput = { ...withSchema(target.schema), name: target.name, columns: inputs.get(label)! };
    const rename = (columns: string[], of = names) => columns.flatMap((column) => of.get(column) ?? []);
    const complete = (columns: string[], of = names) => columns.every((column) => of.has(column));

    if (table.primaryKey.length > 0) {
      if (complete(table.primaryKey)) definition.primaryKey = rename(table.primaryKey);
      else result.problems.push({ object: label, message: `The primary key of ${label} uses a column that is skipped` });
    } else {
      result.converted.push({
        object: label,
        detail: 'it has no primary key: its rows can be read, but not edited one by one in the Console or API',
      });
    }
    if (table.partitioned) result.converted.push({ object: label, detail: 'the partitioned table becomes one table with all rows' });

    definition.unique = [];
    for (const unique of table.unique) {
      if (!complete(unique.columns)) {
        result.notTransferred.push({ kind: 'unique key', name: `${label}.${unique.name}`, detail: 'it uses a skipped column' });
        continue;
      }
      definition.unique.push({
        name: uniqueName(toColumnName(unique.name), takenIn(target.schema)),
        columns: rename(unique.columns),
      });
    }
    definition.indexes = [];
    for (const index of table.indexes) {
      const special = index.special ?? (complete(index.columns.map((item) => item.column)) ? null : 'it uses a skipped column');
      if (special) {
        result.notTransferred.push({ kind: index.unique ? 'unique index' : 'index', name: `${table.schema}.${index.name}`, detail: special });
        continue;
      }
      if (index.included) {
        result.converted.push({ object: `${table.schema}.${index.name}`, detail: 'extra columns of the index (INCLUDE) are left out' });
      }
      definition.indexes.push({
        name: uniqueName(toColumnName(index.name), takenIn(target.schema)),
        method: index.method,
        ...(index.unique ? { unique: true } : {}),
        columns: index.columns.map((item) => ({
          column: names.get(item.column)!,
          ...(index.method === 'btree' && item.desc ? { order: 'DESC' as const } : {}),
          // PostgreSQL's defaults: NULLS LAST ascending, NULLS FIRST descending.
          ...(index.method === 'btree' && item.desc !== item.nullsFirst
            ? { nulls: item.nullsFirst ? ('FIRST' as const) : ('LAST' as const) }
            : {}),
        })),
      });
    }
    definition.foreignKeys = [];
    const keyNames = new Set(definition.unique.map((unique) => unique.name!));
    for (const key of table.foreignKeys) {
      const other = `${key.schema}.${key.table}`;
      const otherTarget = targets.get(`table:${other}`);
      const otherNames = columnNames.get(other);
      if (!otherTarget || !otherNames || !complete(key.columns) || !complete(key.references, otherNames)) {
        result.notTransferred.push({
          kind: 'foreign key',
          name: `${label}.${key.name}`,
          detail: otherTarget ? 'it uses a skipped column' : `${other} is not part of this import`,
        });
        continue;
      }
      definition.foreignKeys.push({
        name: uniqueName(toColumnName(key.name), keyNames),
        columns: rename(key.columns),
        references: { ...withSchema(otherTarget.schema), table: otherTarget.name, columns: rename(key.references, otherNames) },
        onDelete: FOREIGN_KEY_ACTIONS[key.onDelete] ?? 'no_action',
        onUpdate: FOREIGN_KEY_ACTIONS[key.onUpdate] ?? 'no_action',
      });
    }

    result.tables.push({
      source: label,
      select: selectSql(table, kept.get(label)!, names),
      estimatedRows: table.estimatedRows,
      bytes: table.bytes,
      definition,
    });
  }
  for (const item of source.others) {
    // Constraints and triggers of tables left out are not worth reporting.
    if ([...excluded].some((name) => item.name.startsWith(`${name}.`))) continue;
    result.notTransferred.push(item);
  }
  return result;
}

/** Aliased to the new names: CubiBase compares the file header with them. */
function selectSql(table: SourceTable, columns: SourceColumn[], names: Map<string, string>): string {
  const from = `${table.inherited ? 'ONLY ' : ''}${quoteName(table.schema)}.${quoteName(table.name)}`;
  return `SELECT ${columns.map((column) => `${quoteName(column.name)} AS ${quoteName(names.get(column.name)!)}`).join(', ')} FROM ${from}`;
}

function convertColumn(
  column: SourceColumn,
  object: string,
  targets: Map<string, { schema: string; name: string }>,
  options: ConvertOptions,
  result: Conversion,
): ColumnInput | null {
  const type = convertType(column, object, targets, options, result);
  if (!type) return null;
  const input: ColumnInput = { name: '', ...type };
  if (column.array) input.array = true;
  if (!column.notNull) input.nullable = true;
  if (column.domain) {
    result.converted.push({ object, detail: `the domain ${column.domain} becomes its base type; its rules are not checked` });
  }
  if (column.generated) {
    result.converted.push({ object, detail: 'the generated column becomes an ordinary one with its current values' });
    return input;
  }
  const integer = INTEGERS.has(input.type) && !input.array;
  if (column.identity || (column.default && /^nextval\(/.test(column.default))) {
    if (integer && column.notNull) input.identity = true;
    else result.converted.push({ object, detail: 'the automatic number is not kept: the column is not a required integer' });
    return input;
  }
  if (column.default === null) return input;
  const value = convertDefault(column.default, input);
  if (value === undefined) {
    result.notTransferred.push({ kind: 'default value', name: object, detail: column.default.slice(0, 200) });
  } else if (value !== null) {
    input.default = value;
  }
  return input;
}

function convertType(
  column: SourceColumn,
  object: string,
  targets: Map<string, { schema: string; name: string }>,
  options: ConvertOptions,
  result: Conversion,
): Omit<ColumnInput, 'name'> | null {
  const { type, typmod } = column;
  if (column.kind === 'e') {
    const target = targets.get(`type:${column.typeSchema}.${type}`)!;
    return { type: 'enum', enum: { ...(target.schema === 'public' ? {} : { schema: target.schema }), name: target.name } };
  }
  if (column.typeSchema === 'pg_catalog') {
    if (SIMPLE_TYPES[type]) return { type: SIMPLE_TYPES[type] };
    // typmod of varchar and char: length + 4.
    if (type === 'varchar') return typmod > 4 ? { type: 'varchar', length: typmod - 4 } : { type: 'varchar' };
    if (type === 'bpchar') return typmod > 4 ? { type: 'char', length: typmod - 4 } : { type: 'char' };
    if (type === 'time' || type === 'timestamp' || type === 'timestamptz') {
      return typmod >= 0 ? { type, precision: typmod } : { type };
    }
    if (type === 'numeric') {
      if (typmod < 4) return { type: 'numeric' };
      const precision = ((typmod - 4) >> 16) & 0xffff;
      const scale = (((typmod - 4) & 0x7ff) ^ 1024) - 1024; // signed since PostgreSQL 15
      if (scale >= 0 && scale <= precision) return { type: 'numeric', precision, scale };
      result.converted.push({ object, detail: `numeric(${precision}, ${scale}) becomes numeric without limits` });
      return { type: 'numeric' };
    }
  }
  const near = NEAR_TYPES[type];
  if (near && column.kind === 'b') {
    result.converted.push({ object, detail: near.detail });
    return { type: near.type };
  }
  if (options.unsupported === 'text') {
    result.converted.push({ object, detail: `${type} becomes text` });
    return { type: 'text' };
  }
  if (options.unsupported === 'skip') {
    result.notTransferred.push({ kind: 'column', name: object, detail: `CubiBase has no ${type} type` });
    return null;
  }
  result.problems.push({
    object,
    message: `${object} has the type ${type}, which CubiBase does not have. Add --unsupported text (keep the values as text) or --unsupported skip (leave the column out).`,
  });
  return null;
}

/**
 * pg_get_expr text to a default. undefined: cannot be carried over. null: no
 * default at all (NULL).
 */
export function convertDefault(expression: string, column: Pick<ColumnInput, 'type' | 'array'>): ColumnInput['default'] | null | undefined {
  let text = expression.trim();
  while (/^\(.*\)$/s.test(text) && balanced(text.slice(1, -1))) text = text.slice(1, -1).trim();
  const timed = ['date', 'time', 'timestamp', 'timestamptz'].includes(column.type) && !column.array;
  if (timed && /^(now\(\)|CURRENT_TIMESTAMP(\(\d\))?|LOCALTIMESTAMP(\(\d\))?|transaction_timestamp\(\)|statement_timestamp\(\)|clock_timestamp\(\)|CURRENT_DATE|\(?now\(\)\)?::(date|time.*)|timezone\('utc'::text, now\(\)\)|\(?now\(\) AT TIME ZONE 'utc'::text\)?)$/i.test(text)) {
    return 'now()';
  }
  if (column.type === 'uuid' && /^("?\w+"?\.)?(gen_random_uuid|uuid_generate_v4)\(\)$/.test(text)) return 'gen_random_uuid()';
  if (/^NULL(::.+)?$/i.test(text)) return null;
  if (column.type === 'boolean' && /^(true|false)$/i.test(text)) return text.toLowerCase();
  if (/^ARRAY\[\]::/.test(text) && column.array) return { value: '{}' };
  if (/^-?\d+(\.\d+)?$/.test(text)) return { value: text };
  const literal = /^(E?)'((?:[^']|'')*)'(?:::(.+))?$/s.exec(text);
  if (literal) {
    // A second cast can change the value: 'x'::a::b stays out.
    if (literal[3] && !/^("[^"]+"|[\w ]+)(\.("[^"]+"|\w+))?(\(\d+(,\s*\d+)?\))?( with(out)? time zone)?(\[\])*$/.test(literal[3])) return undefined;
    let value = literal[2]!.replaceAll("''", "'");
    if (literal[1]) {
      if (/\\[^\\]/.test(value.replaceAll('\\\\', ''))) return undefined;
      value = value.replaceAll('\\\\', '\\');
    }
    return { value };
  }
  const cast = /^(-?\d+(?:\.\d+)?)::[\w ]+(\(\d+(,\s*\d+)?\))?$/.exec(text) ?? /^\((-?\d+(?:\.\d+)?)\)::[\w ]+(\(\d+(,\s*\d+)?\))?$/.exec(text);
  return cast ? { value: cast[1]! } : undefined;
}

function balanced(text: string): boolean {
  let depth = 0;
  let quoted = false;
  for (const char of text) {
    if (char === "'") quoted = !quoted;
    if (quoted) continue;
    if (char === '(') depth += 1;
    if (char === ')' && (depth -= 1) < 0) return false;
  }
  return depth === 0;
}
