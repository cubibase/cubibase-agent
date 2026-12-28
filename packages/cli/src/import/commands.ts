import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, openAsBlob, rmSync } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Client } from 'pg';
import { to as copyTo } from 'pg-copy-streams';
import {
  ControlClient,
  CsvAnalyzer,
  planCsvImport,
  toColumnName,
  type CsvAnalysis,
  type DatabaseImportInput,
  type ImportCheck,
  type ImportFileInput,
  type ImportInput,
  type ImportStatus,
  type TableInput,
} from '@cubibasehq/client';
import { convert, type Conversion, type ConvertOptions } from './convert.js';
import { openSource, readSource, type SourceDatabase, type SourceOptions } from './source.js';

export interface DatabaseImportFlags {
  source: SourceOptions;
  schemas?: string[];
  options: ConvertOptions;
}

/** Progress goes to stderr: stdout stays one JSON document. */
function say(message: string): void {
  process.stderr.write(`${message}\n`);
}

/** An import that ended without the data. Carries the full answer for stdout. */
export class ImportNotDone extends Error {
  constructor(message: string, readonly report: unknown) {
    super(message);
  }
}

/** import check: reads the source, asks CubiBase, changes nothing anywhere. */
export async function checkDatabase(client: ControlClient, projectId: string, flags: DatabaseImportFlags) {
  const source = await openSource(flags.source);
  try {
    const database = await readSource(source, flags.schemas);
    return await review(client, projectId, database, convert(database, flags.options));
  } finally {
    await source.end().catch(() => undefined);
  }
}

/** import run: check, export to this computer, upload, load. */
export async function runDatabase(client: ControlClient, projectId: string, flags: DatabaseImportFlags) {
  return withTempDirectory(async (directory) => {
    const source = await openSource(flags.source);
    let definition: DatabaseImportInput;
    let report: Awaited<ReturnType<typeof review>>;
    const paths: string[] = [];
    try {
      const database = await readSource(source, flags.schemas);
      const conversion = convert(database, flags.options);
      report = await review(client, projectId, database, conversion);
      if (!report.ok) throw new ImportNotDone('The import cannot start. Fix the problems listed in the report.', report);
      const tables: DatabaseImportInput['tables'] = [];
      for (const [index, table] of conversion.tables.entries()) {
        const path = join(directory, `${index}.csv`);
        const file = await exportTable(source, table.select, path);
        say(`Exported ${table.source} (${file.rowCount} rows, ${index + 1} of ${conversion.tables.length})`);
        paths.push(path);
        tables.push({ ...table.definition, file });
      }
      definition = { kind: 'database', enums: conversion.enums, tables };
    } finally {
      await source.end().catch(() => undefined);
    }
    const { ok: _ok, problems: _problems, ...rest } = report;
    return { import: await upload(client, projectId, definition, paths), ...rest };
  });
}

async function review(client: ControlClient, projectId: string, database: SourceDatabase, conversion: Conversion) {
  if (conversion.tables.length === 0) {
    conversion.problems.push({ object: 'database', message: 'There is no table to import' });
  }
  const problems: Array<{ code?: string; object?: string; message: string }> = [...conversion.problems];
  let server: ImportCheck | null = null;
  // Names or types it cannot express would only be refused a second time.
  if (problems.length === 0) {
    server = await client.checkImport(projectId, {
      kind: 'database',
      enums: conversion.enums,
      // Sizes are PostgreSQL's estimate here; run sends the real ones.
      tables: conversion.tables.map((table) => ({
        ...table.definition,
        file: { sizeBytes: Math.max(1, table.bytes), sha256: '0'.repeat(64), rowCount: table.estimatedRows },
      })),
    });
    problems.push(...server.problems.map((item) => ({ code: item.code, object: item.table, message: item.message })));
  }
  const custom = [...new Set(conversion.tables.flatMap((table) => table.definition.schema ?? []))];
  return {
    ok: problems.length === 0,
    problems,
    source: { postgres: database.version, tables: database.tables.length },
    tables: conversion.tables.map((table) => ({
      from: table.source,
      to: `${table.definition.schema ?? 'public'}.${table.definition.name}`,
      columns: table.definition.columns.length,
      estimatedRows: table.estimatedRows,
    })),
    types: conversion.enums.map((item) => `${item.schema ?? 'public'}.${item.name}`),
    schemasToCreate: server?.schemasToCreate ?? [],
    renamed: conversion.renamed,
    converted: conversion.converted,
    notTransferred: conversion.notTransferred,
    notes: [
      'New tables start private: no app can read them until you expose them and add policies.',
      ...(custom.length > 0
        ? [`The Data API serves only the public schema. Tables in ${custom.join(', ')} are reachable from the Console and SQL functions. To put them in public, use --map ${custom[0]}=public.`]
        : []),
    ],
  };
}

async function exportTable(source: Client, select: string, path: string): Promise<ImportFileInput> {
  const hash = createHash('sha256');
  let sizeBytes = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      sizeBytes += chunk.length;
      callback(null, chunk);
    },
  });
  const copy = source.query(copyTo(`COPY (${select}) TO STDOUT WITH (FORMAT csv, HEADER, ENCODING 'UTF8')`));
  await pipeline(copy, meter, createWriteStream(path, { mode: 0o600, flags: 'wx' }));
  const file = { sizeBytes, sha256: hash.digest('hex'), rowCount: copy.rowCount };
  return file;
}

async function upload(client: ControlClient, projectId: string, input: ImportInput, paths: string[]): Promise<ImportStatus> {
  const files = await Promise.all(paths.map((path) => openAsBlob(path, { type: 'text/csv' })));
  let last = '';
  const status = await client.runImport(projectId, input, files, {
    onStatus(current) {
      const line = describe(current);
      if (line !== last) say(line);
      last = line;
    },
  });
  if (status.status !== 'succeeded') {
    throw new ImportNotDone(status.error?.message ?? `The import was ${status.status}. Nothing was imported.`, status);
  }
  return status;
}

function describe(status: ImportStatus): string {
  if (status.status === 'awaiting_upload') return `Import ${status.id}: uploading ${status.tables.length} file(s)`;
  if (status.progress) {
    const { step, table, tablesDone, tablesTotal } = status.progress;
    return `Import ${status.id}: ${step}${table ? ` ${table}` : ''} (${tablesDone} of ${tablesTotal} tables done)`;
  }
  return `Import ${status.id}: ${status.status}`;
}

export interface CsvFlags {
  file: string;
  schema?: string;
  /** An existing table... */
  table?: string;
  /** ...or the name of a new one. Defaults to the file name. */
  create?: string;
  delimiter?: string;
  /** "Header=column" */
  map?: Record<string, string>;
  skip?: string[];
  /** Replaces the detected columns of a new table. */
  columns?: TableInput['columns'];
  check?: boolean;
}

export async function importCsv(client: ControlClient, projectId: string, flags: CsvFlags) {
  const { analysis, file } = await readCsv(flags.file, flags.delimiter);
  const create = flags.table ? flags.create : (flags.create ?? toColumnName(basename(flags.file).replace(/\.[^.]*$/, ''), 41));
  const input = await planCsvImport(client, projectId, analysis, file, { ...flags, create });
  const check = await client.checkImport(projectId, input);
  const plan = {
    table: `${flags.schema ?? 'public'}.${flags.table ?? input.create!.name}`,
    newTable: input.create !== undefined,
    rows: analysis.rowCount,
    columns: input.columns.map((item) => ({
      header: item.header,
      column: item.column,
      ...(input.create && item.column ? { type: input.create.columns.find((column) => column.name === item.column)?.type } : {}),
    })),
    ...(input.create ? { definition: input.create } : {}),
  };
  if (flags.check) return { ok: check.ok, problems: check.problems, ...plan };
  if (!check.ok) {
    throw new ImportNotDone('The import cannot start. Fix the problems listed in the report.', { ...plan, problems: check.problems });
  }
  return { import: await upload(client, projectId, input, [flags.file]), ...plan };
}

async function readCsv(path: string, delimiter?: string): Promise<{ analysis: CsvAnalysis; file: ImportFileInput }> {
  const analyzer = new CsvAnalyzer({ delimiter });
  const hash = createHash('sha256');
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let sizeBytes = 0;
  const decode = (chunk?: Buffer) => {
    try {
      return chunk ? decoder.decode(chunk, { stream: true }) : decoder.decode();
    } catch {
      throw new Error(`${path} is not UTF-8. Save it as "CSV UTF-8" and try again.`);
    }
  };
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
    hash.update(chunk);
    sizeBytes += chunk.length;
    analyzer.push(decode(chunk));
  }
  analyzer.push(decode());
  // Hash and rows describe the same bytes only if the file held still.
  if ((await stat(path)).size !== sizeBytes) throw new Error(`${path} changed while it was read. Try again.`);
  return { analysis: analyzer.finish(), file: { sizeBytes, sha256: hash.digest('hex') } };
}

/** Exported rows never outlive the command, not even after Ctrl+C. */
async function withTempDirectory<T>(work: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'cubibase-import-'));
  const stop = (signal: NodeJS.Signals) => {
    rmSync(directory, { recursive: true, force: true });
    say('Stopped. An import that already started keeps running: see "cubibase import status".');
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    return await work(directory);
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    await rm(directory, { recursive: true, force: true });
  }
}
