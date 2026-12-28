import { afterEach, describe, expect, test } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createCubiBaseMcpServer } from '@cubibasehq/mcp';
import { analyzeCsv, ControlClient, CsvAnalyzer, suggestTable, toColumnName } from '../packages/client/src/index.js';
import { convert, convertDefault } from '../packages/cli/src/import/convert.js';
import { sourceConfig, type SourceColumn, type SourceDatabase, type SourceTable } from '../packages/cli/src/import/source.js';

describe('CSV analysis', () => {
  const types = (text: string) => Object.fromEntries(analyzeCsv(text).columns.map((column) => [column.name, column.type]));

  test('suggests types that fit every row, and keeps doubtful values as text', () => {
    const text = [
      'id,Zip,Total,Big,Active,Born,At,Zoned,Data,Us date,Mixed',
      '1,00123,12.50,9999999999,true,2024-02-29,2024-01-01 10:00,2024-01-01T10:00:00Z,"{""a"":1}",03/04/2025,1',
      '2,99999,3,1,FALSE,2023-12-31,2024-01-01 10:00:01.5,2024-01-01 10:00:00+02,[],12/31/2025,x',
    ].join('\n');
    expect(types(text)).toEqual({
      id: 'integer', zip: 'text', total: 'numeric', big: 'bigint', active: 'boolean', born: 'date',
      at: 'timestamp', zoned: 'timestamptz', data: 'jsonb', us_date: 'text', mixed: 'text',
    });
    expect(types('a\n2023-02-29\n')).toEqual({ a: 'text' });
  });

  test('reads the same file however it is cut', () => {
    const text = '\ufeffname;"note ""x"""\r\n"a;b";"line\r\nbreak"\r\nc;"say ""hi"""';
    const whole = analyzeCsv(text);
    expect(whole).toMatchObject({ delimiter: ';', rowCount: 2, sample: [['a;b', 'line\r\nbreak'], ['c', 'say "hi"']] });
    for (let size = 1; size < 8; size += 1) {
      const analyzer = new CsvAnalyzer();
      for (let at = 0; at < text.length; at += size) analyzer.push(text.slice(at, at + size));
      expect(analyzer.finish()).toEqual(whole);
    }
  });

  test('says what is wrong with a broken file', () => {
    expect(() => analyzeCsv('')).toThrow('empty');
    expect(() => analyzeCsv('a,b\n1,2\n3\n')).toThrow('Row 2 has 1 values');
    expect(() => analyzeCsv('a\n"open\n')).toThrow('never closed');
  });

  test('suggests a table with a key', () => {
    const withId = suggestTable(analyzeCsv('id,name\n7,a\n9,b\n'), 'people');
    expect(withId.create.columns[0]).toEqual({ name: 'id', type: 'integer', primaryKey: true, identity: true });
    const repeated = suggestTable(analyzeCsv('id,name\n7,a\n7,b\n'), 'people', 'crm');
    expect(repeated.create.schema).toBe('crm');
    expect(repeated.create.columns.map((column) => [column.name, column.primaryKey ?? false])).toEqual([
      ['id_2', true], ['id', false], ['name', false],
    ]);
    expect(repeated.columns).toEqual([{ header: 'id', column: 'id' }, { header: 'name', column: 'name' }]);
  });

  test('names', () => {
    expect(['userID', 'HTTPServer', 'Été (total)', '2024 sales', '_id', '日本', 'a'.repeat(80)].map((name) => toColumnName(name))).toEqual([
      'user_id', 'http_server', 'ete_total', 'n2024_sales', 'id', 'column', 'a'.repeat(63),
    ]);
  });
});

const column = (name: string, type: string, extra: Partial<SourceColumn> = {}): SourceColumn => ({
  name, type, typeSchema: 'pg_catalog', kind: 'b', typmod: -1, array: false, domain: null, notNull: true,
  default: null, identity: false, generated: false, ...extra,
});
const table = (name: string, columns: SourceColumn[], extra: Partial<SourceTable> = {}): SourceTable => ({
  schema: 'public', name, partitioned: false, inherited: false, estimatedRows: 1, bytes: 1, columns,
  primaryKey: [columns[0]!.name], unique: [], foreignKeys: [], indexes: [], ...extra,
});
const database = (tables: SourceTable[], extra: Partial<SourceDatabase> = {}): SourceDatabase => ({
  version: '16', tables, enums: [], others: [], ...extra,
});

describe('converting a source database', () => {
  test('types and their limits', () => {
    const { tables, problems } = convert(database([
      table('t', [
        column('a', 'varchar', { typmod: 24 }), column('b', 'numeric', { typmod: ((10 << 16) | 2) + 4 }), column('c', 'numeric'),
        column('d', 'timestamp', { typmod: 3 }), column('e', 'int4', { array: true, notNull: false }), column('f', 'bpchar', { typmod: 7 }),
        column('g', 'int8', { default: `nextval('public.t_g_seq'::regclass)` }),
      ]),
    ]));
    expect(problems).toEqual([]);
    expect(tables[0]!.definition.columns).toEqual([
      { name: 'a', type: 'varchar', length: 20 }, { name: 'b', type: 'numeric', precision: 10, scale: 2 }, { name: 'c', type: 'numeric' },
      { name: 'd', type: 'timestamp', precision: 3 }, { name: 'e', type: 'integer', array: true, nullable: true },
      { name: 'f', type: 'char', length: 3 }, { name: 'g', type: 'bigint', identity: true },
    ]);
  });

  test('renames everywhere, without collisions, and exports under the new names', () => {
    const result = convert(database([
      table('UserAccount', [column('Id', 'int4'), column('userName', 'text'), column('user_name', 'text')]),
      table('user_account', [column('id', 'int4'), column('ownerId', 'int4')], {
        foreignKeys: [{ name: 'FK_Owner', columns: ['ownerId'], schema: 'public', table: 'UserAccount', references: ['Id'], onDelete: 'c', onUpdate: 'a' }],
      }),
    ]));
    const [first, second] = result.tables;
    expect(first!.definition.name).toBe('user_account');
    expect(first!.select).toBe('SELECT "Id" AS "id", "userName" AS "user_name", "user_name" AS "user_name_2" FROM "public"."UserAccount"');
    expect(second!.definition.name).toBe('user_account_2');
    expect(second!.definition.foreignKeys).toEqual([
      { name: 'fk_owner', columns: ['owner_id'], references: { table: 'user_account', columns: ['id'] }, onDelete: 'cascade', onUpdate: 'no_action' },
    ]);
  });

  test('asks about what it cannot decide', () => {
    const odd = database([table('t', [column('id', 'int4'), column('place', 'point')], { schema: 'auth' })]);
    expect(convert(odd).problems.map((item) => item.object)).toEqual(['auth', 'auth.t.place']);
    const text = convert(odd, { map: { auth: 'people' }, unsupported: 'text' });
    expect(text.problems).toEqual([]);
    expect(text.tables[0]!.definition).toMatchObject({ schema: 'people', columns: [{ name: 'id' }, { name: 'place', type: 'text' }] });
    const skip = convert(odd, { map: { auth: 'people' }, unsupported: 'skip' });
    expect(skip.tables[0]!.definition.columns).toHaveLength(1);
    expect(skip.notTransferred).toMatchObject([{ kind: 'column', name: 'auth.t.place' }]);
    expect(convert(odd, { map: { nope: 'x' }, exclude: ['public.nope'] }).problems.map((item) => item.object)).toEqual(
      expect.arrayContaining(['nope', 'public.nope']),
    );
  });

  test('a foreign key to a table that stays behind is reported, not lost', () => {
    const parent = table('parent', [column('id', 'int4')]);
    const child = table('child', [column('id', 'int4')], {
      foreignKeys: [{ name: 'fk', columns: ['id'], schema: 'public', table: 'parent', references: ['id'], onDelete: 'a', onUpdate: 'a' }],
    });
    const result = convert(database([parent, child]), { exclude: ['public.parent'] });
    expect(result.tables[0]!.definition.foreignKeys).toEqual([]);
    expect(result.notTransferred).toEqual([{ kind: 'foreign key', name: 'public.child.fk', detail: 'public.parent is not part of this import' }]);
  });

  test.each([
    [`'it''s'::text`, 'text', { value: `it's` }],
    [`E'a\\\\b'::text`, 'text', { value: 'a\\b' }],
    [`'{}'::jsonb`, 'jsonb', { value: '{}' }],
    [`'-1'::integer`, 'integer', { value: '-1' }],
    ['(0)::numeric', 'numeric', { value: '0' }],
    ['CURRENT_TIMESTAMP', 'timestamp', 'now()'],
    [`timezone('utc'::text, now())`, 'timestamp', 'now()'],
    ['public.uuid_generate_v4()', 'uuid', 'gen_random_uuid()'],
    ['NULL::character varying', 'varchar', null],
    ['true', 'boolean', 'true'],
    [`upper('x'::text)`, 'text', undefined],
    [`('a'::text || 'b'::text)`, 'text', undefined],
    ['now()', 'text', undefined],
    [`(now() + '1 day'::interval)`, 'timestamptz', undefined],
  ])('default %s of a %s column', (expression, type, expected) => {
    expect(convertDefault(expression, { type })).toEqual(expected);
  });
});

describe('source connection', () => {
  test('verifies the server unless it is this computer, whatever the URL asks', () => {
    const ssl = (url: string, extra = {}) => sourceConfig({ url, ...extra }).ssl;
    expect(ssl('postgresql://u:p@db.example.com/x?sslmode=no-verify&schema=public')).toEqual({ rejectUnauthorized: true });
    expect(ssl('postgresql://u:p@db.example.com/x?sslmode=disable')).toEqual({ rejectUnauthorized: true });
    expect(ssl('postgresql://u:p@localhost/x')).toBe(false);
    expect(ssl('postgresql://u:p@localhost/x', { tls: 'verify' })).toEqual({ rejectUnauthorized: true });
    expect(ssl('postgresql://u:p@10.0.0.5/x', { tls: 'off' })).toBe(false);
    expect(sourceConfig({ url: 'postgresql://u:p@db.example.com/x?sslmode=require&schema=a' }).connectionString).toBe('postgresql://u:p@db.example.com/x');
    expect(() => sourceConfig({ url: 'mysql://u:hunter2@h/x' })).toThrow(/^The source URL must start with postgresql:\/\/$/);
  });
});

describe('running an import', () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  /** The control API and the upload target, failing the first upload. */
  async function start(failUploads: number) {
    const calls: string[] = [];
    let uploads = 0;
    const status = (value: string) => JSON.stringify({ id: 'imp', status: value, tables: [], progress: null, result: null, error: null });
    server = createServer((req, res) => {
      req.resume().on('end', () => {
        calls.push(`${req.method} ${req.url}`);
        const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
        const links = JSON.stringify([{ index: 0, table: 'public.t', url: `${base}/s3`, fields: { key: 'k' }, contentType: 'text/csv' }]);
        res.setHeader('content-type', 'application/json');
        if (req.url === '/s3') return res.writeHead(++uploads <= failUploads ? 500 : 204).end();
        if (req.url!.endsWith('/uploads')) return res.end(`{"uploads":${links}}`);
        if (req.url!.endsWith('/start')) return res.end(status('queued'));
        if (req.method === 'GET') return res.end(status('succeeded'));
        return res.end(status('awaiting_upload').replace(/}$/, `,"uploads":${links}}`));
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const client = new ControlClient({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: 't' });
    const input = { kind: 'csv' as const, target: { table: 't' }, columns: [], file: { sizeBytes: 1, sha256: '' } };
    return { calls, run: () => client.runImport('p', input, [new Blob(['x'])], { pollMs: 5 }) };
  }

  test('retries an upload with a fresh link', async () => {
    const { calls, run } = await start(1);
    expect((await run()).status).toBe('succeeded');
    expect(calls).toEqual([
      'POST /v1/projects/p/imports', 'POST /s3', 'POST /v1/projects/p/imports/imp/uploads', 'POST /s3',
      'POST /v1/projects/p/imports/imp/start', 'GET /v1/projects/p/imports/imp',
    ]);
  });

  test('cancels the import when the files cannot be uploaded', async () => {
    const { calls, run } = await start(99);
    await expect(run()).rejects.toMatchObject({ code: 'storage_upload_failed' });
    expect(calls.at(-1)).toBe('POST /v1/projects/p/imports/imp/cancel');
  });
});

describe('importing over MCP', () => {
  async function connect(readOnly = false) {
    const requests: Array<{ path: string; body: unknown }> = [];
    const reply = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    const fetchImpl = (async (target: string | URL | Request, init?: RequestInit) => {
      const path = String(target).replace('http://engine', '');
      requests.push({ path, body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body });
      if (path.endsWith('/check')) return reply({ ok: true, problems: [], schemasToCreate: [], files: 1, totalBytes: 1 });
      if (path === '/s3') return new Response(null, { status: 204 });
      if (path.endsWith('/start')) return reply({ id: 'imp', status: 'succeeded' });
      if (path.includes('/tables')) return reply({ tables: [{ name: 'people', columns: [{ name: 'id' }, { name: 'full_name' }] }] });
      return reply({ id: 'imp', status: 'awaiting_upload', uploads: [{ index: 0, table: 't', url: 'http://engine/s3', fields: {}, contentType: 'text/csv' }] });
    }) as typeof fetch;
    const server = createCubiBaseMcpServer({ token: 't', baseUrl: 'http://engine', readOnly, fetchImpl });
    const client = new Client({ name: 'test', version: '0.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const call = async (args: Record<string, unknown>) => {
      const result = await client.callTool({ name: 'cubibase_import_csv', arguments: { projectId: 'p', ...args } });
      return { isError: result.isError, body: JSON.parse((result.content as Array<{ text: string }>)[0]!.text) };
    };
    return { requests, client, call };
  }

  test('creates a table from CSV text', async () => {
    const { requests, call } = await connect();
    const { isError, body } = await call({ create: 'people', content: 'Full Name;Âge\nZoé;30\n' });
    expect(isError).toBeUndefined();
    expect(body).toMatchObject({ import: { status: 'succeeded' }, rows: 1 });
    expect(requests.map((request) => request.path)).toEqual([
      '/v1/projects/p/imports/check', '/v1/projects/p/imports', '/s3', '/v1/projects/p/imports/imp/start',
    ]);
    expect(requests[1]!.body).toMatchObject({
      delimiter: ';',
      create: { name: 'people', columns: [{ name: 'id', identity: true }, { name: 'full_name', type: 'text' }, { name: 'age', type: 'integer' }] },
      // Bytes, not characters.
      file: { sizeBytes: 23, rowCount: 1 },
    });
  });

  test('check changes nothing, and a header without a column is refused', async () => {
    const { requests, call } = await connect();
    expect((await call({ table: 'people', content: 'id,Full Name\n1,Zoé\n', check: true })).body).toMatchObject({ ok: true, rows: 1 });
    expect(requests.map((request) => request.path)).toEqual(['/v1/projects/p/tables?schema=public', '/v1/projects/p/imports/check']);
    const refused = await call({ table: 'people', content: 'id,Phone\n1,2\n' });
    expect(refused.isError).toBe(true);
    expect(refused.body.message).toContain('No column of public.people matches "Phone"');
  });

  test('read-only sessions can look at imports but not start them', async () => {
    const { client } = await connect(true);
    const names = (await client.listTools()).tools.map((tool) => tool.name).filter((name) => name.includes('import'));
    expect(names).toEqual(['cubibase_list_imports', 'cubibase_get_import']);
  });
});
