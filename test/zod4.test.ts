import { describe, expect, test } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createCubiBaseMcpServer } from '@cubibasehq/mcp';

// Regression coverage for the Zod 3 -> 4 migration (zod >= 4.6.6, GHSA-mrhx-c7xc-m3w5).
// Zod 4 changed z.record() to require an explicit key schema and made record parsing
// exhaustive over keys; these tests pin the JSON Schema published to MCP clients and
// the runtime validation of free-form object inputs (row values, filters, variables).

function stubFetch(routes: Array<{ match: string | RegExp; status?: number; body: unknown }>) {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : undefined });
    const route = routes.find((r) => (typeof r.match === 'string' ? url.includes(r.match) : r.match.test(url)));
    if (!route) return new Response(JSON.stringify({ error: { code: 'not_stubbed', message: url } }), { status: 599 });
    return new Response(JSON.stringify(route.body), { status: route.status ?? 200 });
  };
  return { calls, fetchImpl };
}

async function connect(options: Parameters<typeof createCubiBaseMcpServer>[0]) {
  const server = createCubiBaseMcpServer(options);
  const client = new Client({ name: 'test', version: '0.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return { client, server };
}

describe('zod 4 input schemas over the wire', () => {
  test('every tool publishes a JSON Schema object; record fields keep additionalProperties', async () => {
    const { client, server } = await connect({ token: 't', serviceKey: 'cb_sec_x', baseUrl: 'http://127.0.0.1:1' });
    const tools = (await client.listTools()).tools;
    expect(tools.length).toBeGreaterThanOrEqual(15);
    for (const tool of tools) {
      expect(tool.inputSchema.type, tool.name).toBe('object');
    }
    const byName = new Map(tools.map((t) => [t.name, t.inputSchema]));

    const insert = byName.get('cubibase_insert_row')!;
    expect((insert.properties as Record<string, unknown>).values).toMatchObject({
      type: 'object',
      propertyNames: { type: 'string' },
      additionalProperties: {},
    });
    expect(insert.required).toEqual(expect.arrayContaining(['projectId', 'table', 'values']));

    const list = byName.get('cubibase_list_rows')!;
    expect((list.properties as Record<string, unknown>).filters).toMatchObject({
      type: 'object',
      additionalProperties: { type: 'string' },
    });

    const preview = byName.get('cubibase_preview_email_template')!;
    expect((preview.properties as Record<string, unknown>).variables).toMatchObject({
      type: 'object',
      additionalProperties: { type: ['string', 'number', 'boolean'] },
    });

    await client.close(); await server.close();
  });

  test('free-form row values survive validation and reach the Control API intact', async () => {
    const { calls, fetchImpl } = stubFetch([
      { match: '/v1/projects/p1/tables/notes/rows', status: 201, body: { id: 'r1' } },
    ]);
    const { client, server } = await connect({ token: 't', baseUrl: 'https://api.example.com', fetchImpl });
    const values = { title: 'hello', views: 3, published: false, meta: { nested: [1, 2] }, missing: null };
    const result = await client.callTool({
      name: 'cubibase_insert_row',
      arguments: { projectId: 'p1', table: 'notes', values },
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(calls[0]!.body!)).toEqual({ values });
    await client.close(); await server.close();
  });

  test('record value types are still enforced (bad variables rejected before any HTTP call)', async () => {
    const { calls, fetchImpl } = stubFetch([]);
    const { client, server } = await connect({ token: 't', baseUrl: 'https://api.example.com', fetchImpl });
    const result = await client.callTool({
      name: 'cubibase_preview_email_template',
      arguments: { projectId: 'p1', template: 'welcome', variables: { name: { not: 'scalar' } } },
    });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
    await client.close(); await server.close();
  });

  test('string filters pass through to the rows query string', async () => {
    const { calls, fetchImpl } = stubFetch([
      { match: '/v1/projects/p1/tables/notes/rows', body: { rows: [], total: 0 } },
    ]);
    const { client, server } = await connect({ token: 't', baseUrl: 'https://api.example.com', fetchImpl });
    const result = await client.callTool({
      name: 'cubibase_list_rows',
      arguments: { projectId: 'p1', table: 'notes', limit: 5, filters: { status: 'eq.active' } },
    });
    expect(result.isError).toBeFalsy();
    expect(calls[0]!.url).toContain('status=eq.active');
    await client.close(); await server.close();
  });
});
