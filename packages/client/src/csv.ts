import type { ColumnInput, ControlClient, CsvImportInput, ImportFileInput, TableInput } from './control.js';

/**
 * Reads a CSV file to suggest a table for it. Every row is looked at, so a
 * suggested type fits the whole file. Anything ambiguous stays text: "007"
 * is not 7, and "03/04/2025" is not a date.
 */

export interface CsvColumn {
  header: string;
  /** Suggested column name. */
  name: string;
  type: 'text' | 'integer' | 'bigint' | 'numeric' | 'boolean' | 'date' | 'timestamp' | 'timestamptz' | 'uuid' | 'jsonb';
  /** Some rows have no value. */
  nullable: boolean;
  /** An "id" column with a value in every row and no repeats. */
  key: boolean;
}

export interface CsvAnalysis {
  delimiter: string;
  rowCount: number;
  columns: CsvColumn[];
  /** First rows, for a preview. */
  sample: string[][];
}

const DELIMITERS = [',', ';', '\t', '|'];
const SAMPLE_ROWS = 20;

const TESTS: Record<Exclude<CsvColumn['type'], 'text'>, (value: string) => boolean> = {
  boolean: (value) => /^(true|false)$/i.test(value),
  integer: (value) => /^(0|-?[1-9]\d{0,9})$/.test(value) && Math.abs(Number(value)) <= 2_147_483_647,
  bigint: (value) => /^(0|-?[1-9]\d{0,17})$/.test(value),
  numeric: (value) => /^-?(0|[1-9]\d*)(\.\d+)?$/.test(value) && value.length <= 100,
  uuid: (value) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value),
  date: isDate,
  timestamp: (value) => isTimestamp(value, false),
  timestamptz: (value) => isTimestamp(value, true),
  jsonb: isJson,
};
type Guess = keyof typeof TESTS;
/** Narrowest first: the first type every value fits wins. */
const ORDER: Guess[] = ['boolean', 'integer', 'bigint', 'numeric', 'uuid', 'date', 'timestamp', 'timestamptz', 'jsonb'];

interface ColumnState {
  header: string;
  guesses: Guess[];
  seen: Set<string> | null;
  empty: boolean;
  any: boolean;
}

/** Push text as it arrives, then finish(). */
export class CsvAnalyzer {
  private delimiter: string | undefined;
  private columns: ColumnState[] | null = null;
  private rows = 0;
  private readonly sample: string[][] = [];
  private head = '';
  private first = true;
  private record: string[] = [];
  private field = '';
  private quoted = false;
  /** A quote inside quotes: closing, or the first half of "". */
  private pendingQuote = false;
  private fieldQuoted = false;
  private skipLineFeed = false;

  constructor(options: { delimiter?: string } = {}) {
    this.delimiter = options.delimiter;
  }

  push(chunk: string): void {
    let text = chunk;
    if (this.first && text.length > 0) {
      this.first = false;
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    }
    if (this.delimiter === undefined) {
      this.head += text;
      const line = firstRecord(this.head);
      if (line === null) {
        if (this.head.length > 256 * 1024) throw new Error('The first line is too long to be a header');
        return;
      }
      this.delimiter = guessDelimiter(line);
      text = this.head;
      this.head = '';
    }
    this.scan(text, this.delimiter);
  }

  finish(): CsvAnalysis {
    if (this.delimiter === undefined) {
      this.delimiter = guessDelimiter(this.head);
      this.scan(this.head, this.delimiter);
    }
    if (this.pendingQuote) this.closeQuote();
    if (this.quoted) throw new Error('A quoted value is never closed. Is this a CSV file?');
    if (this.field !== '' || this.record.length > 0 || this.fieldQuoted) this.endRecord();
    if (!this.columns) throw new Error('The file is empty');
    const taken = new Set<string>();
    return {
      delimiter: this.delimiter,
      rowCount: this.rows,
      sample: this.sample,
      columns: this.columns.map((column) => {
        const name = uniqueName(toColumnName(column.header), taken);
        return {
          header: column.header,
          name,
          type: column.any ? (column.guesses[0] ?? 'text') : 'text',
          nullable: column.empty || this.rows === 0,
          key: this.rows > 0 && column.seen !== null,
        };
      }),
    };
  }

  private scan(text: string, delimiter: string): void {
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index]!;
      if (this.skipLineFeed) {
        this.skipLineFeed = false;
        if (char === '\n') continue;
      }
      if (this.pendingQuote) {
        if (char === '"') {
          this.field += '"';
          this.pendingQuote = false;
          continue;
        }
        this.closeQuote();
      }
      if (this.quoted) {
        if (char === '"') this.pendingQuote = true;
        else {
          // Copy up to the next quote in one go.
          const end = text.indexOf('"', index);
          this.field += text.slice(index, end === -1 ? text.length : end);
          index = (end === -1 ? text.length : end) - 1;
        }
      } else if (char === '"') {
        this.quoted = true;
        this.fieldQuoted = true;
      } else if (char === delimiter) {
        this.endField();
      } else if (char === '\n' || char === '\r') {
        this.skipLineFeed = char === '\r';
        this.endRecord();
      } else {
        this.field += char;
      }
    }
  }

  private closeQuote(): void {
    this.pendingQuote = false;
    this.quoted = false;
  }

  private endField(): void {
    this.record.push(this.field);
    this.field = '';
    this.fieldQuoted = false;
  }

  private endRecord(): void {
    this.endField();
    const record = this.record;
    this.record = [];
    if (!this.columns) {
      this.columns = record.map((header) => ({
        header,
        guesses: [...ORDER],
        seen: toColumnName(header) === 'id' ? new Set() : null,
        empty: false,
        any: false,
      }));
      return;
    }
    if (record.length !== this.columns.length) {
      throw new Error(
        `Row ${this.rows + 1} has ${record.length} values but the header has ${this.columns.length} columns`,
      );
    }
    this.rows += 1;
    if (this.sample.length < SAMPLE_ROWS) this.sample.push(record);
    for (const [index, column] of this.columns.entries()) {
      const value = record[index]!;
      if (value === '') {
        column.empty = true;
        column.seen = null;
        continue;
      }
      column.any = true;
      if (column.guesses.length > 0) column.guesses = column.guesses.filter((guess) => TESTS[guess](value));
      if (column.seen) {
        if (column.seen.has(value)) column.seen = null;
        else column.seen.add(value);
      }
    }
  }
}

export function analyzeCsv(text: string, options: { delimiter?: string } = {}): CsvAnalysis {
  const analyzer = new CsvAnalyzer(options);
  analyzer.push(text);
  return analyzer.finish();
}

/**
 * The table a CSV file suggests: an "id" column without gaps or repeats
 * becomes the primary key, otherwise one is added.
 */
export function suggestTable(
  analysis: CsvAnalysis,
  name: string,
  schema?: string,
): { create: TableInput; columns: CsvImportInput['columns'] } {
  const key = analysis.columns.find(
    (column) => column.name === 'id' && column.key && ['integer', 'bigint', 'uuid', 'text'].includes(column.type),
  );
  const columns: ColumnInput[] = analysis.columns.map((column) => ({
    name: column.name,
    type: column.type,
    ...(column === key
      ? {
          primaryKey: true,
          ...(column.type === 'integer' || column.type === 'bigint' ? { identity: true } : {}),
          ...(column.type === 'uuid' ? { default: 'gen_random_uuid()' } : {}),
        }
      : // Values in every row today do not make a column required.
        { nullable: true }),
  }));
  if (!key) {
    const taken = new Set(columns.map((column) => column.name));
    columns.unshift({ name: uniqueName('id', taken), type: 'bigint', primaryKey: true, identity: true });
  }
  return {
    create: { ...(schema ? { schema } : {}), name, columns },
    columns: analysis.columns.map((column) => ({ header: column.header, column: column.name })),
  };
}

export interface CsvPlanOptions {
  schema?: string;
  /** An existing table... */
  table?: string;
  /** ...or the name of a new one. */
  create?: string;
  /** Header to column. */
  map?: Record<string, string>;
  /** Headers to leave out. */
  skip?: string[];
  /** Replaces the detected columns of a new table. */
  columns?: ColumnInput[];
}

/** Matches the headers of a file to a table, existing or new. */
export async function planCsvImport(
  client: Pick<ControlClient, 'listTables'>,
  projectId: string,
  analysis: CsvAnalysis,
  file: ImportFileInput,
  options: CsvPlanOptions,
): Promise<CsvImportInput> {
  const { table: existing, create: created, map = {}, skip = [] } = options;
  if (existing && created) throw new Error('Choose an existing table (table) or a new one (create), not both');
  const headers = analysis.columns.map((column) => column.header);
  for (const name of [...Object.keys(map), ...skip]) {
    if (!headers.includes(name)) throw new Error(`The file has no column "${name}". It has: ${headers.join(', ')}`);
  }
  const base = { kind: 'csv' as const, delimiter: analysis.delimiter, file: { ...file, rowCount: analysis.rowCount } };
  if (existing) {
    const schema = options.schema ?? 'public';
    const { tables } = await client.listTables(projectId, schema);
    const table = tables.find((item) => item.name === existing);
    if (!table) throw new Error(`The project has no table ${schema}.${existing}. Use create to make one.`);
    const names = new Set(table.columns.map((column) => column.name));
    const columns = headers.map((header) => {
      if (skip.includes(header)) return { header, column: null };
      const column = map[header] ?? (names.has(header) ? header : toColumnName(header));
      if (!names.has(column)) {
        throw new Error(`No column of ${schema}.${existing} matches "${header}". Use map to name its column, or skip to leave it out.`);
      }
      return { header, column };
    });
    return { ...base, target: { schema, table: existing }, columns };
  }
  if (!created) throw new Error('Name an existing table (table) or a new one (create)');
  const suggestion = suggestTable(analysis, created, options.schema);
  const columns = suggestion.columns.map(({ header, column }) => ({
    header,
    column: skip.includes(header) ? null : (map[header] ?? column),
  }));
  const renamed = new Map(suggestion.columns.map((item, index) => [item.column, columns[index]!.column]));
  suggestion.create.columns = suggestion.create.columns.flatMap((column) => {
    const target = renamed.has(column.name) ? renamed.get(column.name)! : column.name;
    return target === null ? [] : [{ ...column, name: target }];
  });
  if (options.columns) suggestion.create.columns = options.columns;
  return { ...base, create: suggestion.create, columns };
}

/** Any label as lowercase snake_case, at most 63 characters. */
export function toColumnName(label: string, max = 63): string {
  const name = label
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^[_0-9]+|_+$/g, (edge) => (/[0-9]/.test(edge) ? `n${edge.replace(/^_+/, '')}` : ''))
    .slice(0, max)
    .replace(/_+$/, '');
  return name || 'column';
}

/** name, name_2, name_3... within the length limit. Adds it to taken. */
export function uniqueName(name: string, taken: Set<string>, max = 63): string {
  let candidate = name;
  for (let count = 2; taken.has(candidate); count += 1) {
    const suffix = `_${count}`;
    candidate = `${name.slice(0, max - suffix.length)}${suffix}`;
  }
  taken.add(candidate);
  return candidate;
}

function firstRecord(text: string): string | null {
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"') quoted = !quoted;
    else if (!quoted && (char === '\n' || char === '\r')) return text.slice(0, index);
  }
  return null;
}

function guessDelimiter(header: string): string {
  const outside = header.replace(/"[^"]*"/g, '');
  let best = ',';
  let most = 0;
  for (const delimiter of DELIMITERS) {
    const count = outside.split(delimiter).length - 1;
    if (count > most) {
      best = delimiter;
      most = count;
    }
  }
  return best;
}

function isDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return year > 0 && month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(2000 + (year % 400), month, 0)).getUTCDate();
}

function isTimestamp(value: string, zone: boolean): boolean {
  const match = /^(\d{4}-\d{2}-\d{2})[T ]([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,9})?)?\s?(Z|[+-]\d{2}(:?\d{2})?)?$/i.exec(value);
  return match !== null && isDate(match[1]!) && (match[5] !== undefined) === zone;
}

function isJson(value: string): boolean {
  if (!/^\s*[[{]/.test(value)) return false;
  try {
    JSON.parse(value);
    return !value.includes('\\u0000');
  } catch {
    return false;
  }
}
