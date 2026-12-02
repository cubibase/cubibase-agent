import { describe, expect, test } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ControlClient, DataClient } from '@cubibasehq/client';
import { createCubiBaseMcpServer } from '@cubibasehq/mcp';

function stubFetch(routes: Array<{ match: string | RegExp; status?: number; body: unknown }>) {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : undefined });
    const route = routes.find((r) => (typeof r.match === 'string' ? url.includes(r.match) : r.match.test(url)));
    if (!route) return new Response(JSON.stringify({ error: { code: 'not_stubbed', message: url } }), { status: 599 });
    const status = route.status ?? 200;
    if (status === 204 || route.body === null) return new Response(null, { status });
    return new Response(JSON.stringify(route.body), { status });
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

describe('DataClient messaging', () => {
  test('sendEmail/getMessage/listMessages hit the service-key data plane', async () => {
    const { calls, fetchImpl } = stubFetch([
      { match: '/messaging/v1/email/send', status: 202, body: { id: 'm1', status: 'queued', recipients: 1, duplicate: false } },
      { match: '/messaging/v1/messages/m1', body: { id: 'm1', status: 'accepted' } },
      { match: '/messaging/v1/messages', body: { messages: [], total: 0 } },
    ]);
    const data = new DataClient({ baseUrl: 'https://app.api.example.com', token: 'cb_sec_x', fetchImpl });
    const sent = await data.sendEmail({
      to: ['a@example.com', 'A@example.com'],
      cc: 'a@example.com',
      subject: 'Receipt',
      text: 'Body',
      idempotencyKey: 'order-1',
    });
    expect(sent).toMatchObject({ id: 'm1', status: 'queued', duplicate: false });
    expect(JSON.parse(calls[0]!.body!)).toMatchObject({ idempotencyKey: 'order-1' });
    await data.getMessage('m1');
    await data.listMessages({ status: 'failed', limit: 10 });
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      'POST /messaging/v1/email/send',
      'GET /messaging/v1/messages/m1',
      'GET /messaging/v1/messages',
    ]);
    expect(new URL(calls[2]!.url).searchParams.get('status')).toBe('failed');
  });

  test('sendEmail forwards storage attachment references verbatim', async () => {
    const { calls, fetchImpl } = stubFetch([
      { match: '/messaging/v1/email/send', status: 202, body: { id: 'm3', status: 'queued', recipients: 1, duplicate: false } },
    ]);
    const data = new DataClient({ baseUrl: 'https://app.api.example.com', token: 'cb_sec_x', fetchImpl });
    await data.sendEmail({
      to: 'a@example.com', subject: 'Invoice', text: 'Attached.',
      attachments: [{ bucket: 'documents', path: 'invoices/2026-11.pdf', filename: 'invoice.pdf' }],
    });
    expect(JSON.parse(calls[0]!.body!)).toMatchObject({
      attachments: [{ bucket: 'documents', path: 'invoices/2026-11.pdf', filename: 'invoice.pdf' }],
    });
  });

  test('messaging alias namespace mirrors the flat methods', async () => {
    const { fetchImpl } = stubFetch([
      { match: '/messaging/v1/email/send', status: 202, body: { id: 'm2', status: 'queued', recipients: 2, duplicate: false } },
    ]);
    const data = new DataClient({ baseUrl: 'https://app.api.example.com', token: 'cb_sec_x', fetchImpl });
    const viaAlias = await data.messaging.email.send({ to: 'a@example.com', template: 'welcome_note', variables: { name: 'Ada' } });
    expect(viaAlias.id).toBe('m2');
    expect(data.messaging.send).toBeDefined();
    expect(data.messaging.getMessage).toBeDefined();
    expect(data.messaging.listMessages).toBeDefined();
  });
});

describe('ControlClient messaging management', () => {
  test('smtp, branding, templates, notifications routes', async () => {
    const { calls, fetchImpl } = stubFetch([{ match: '/v1/', body: { ok: true } }]);
    const client = new ControlClient({ baseUrl: 'https://api.example.com', token: 't', fetchImpl });
    await client.messagingSmtp('p1');
    await client.saveMessagingSmtp('p1', {
      host: 'smtp.example.com', port: 587, tlsMode: 'starttls',
      username: 'u', password: 'p', senderEmail: 'noreply@app.example.com',
    });
    await client.verifyMessagingSmtp('p1');
    await client.sendMessagingTestEmail('p1', 'dev@example.com');
    await client.saveMessagingBranding('p1', { appName: 'App', brandColor: '#112233' });
    await client.listEmailTemplates('p1');
    await client.createEmailTemplate('p1', { key: 'welcome_note', name: 'Welcome', subject: 'Hi {{name}}', text: 'Hello {{name}}' });
    await client.duplicateEmailTemplate('p1', 'welcome_note', 'welcome_copy');
    await client.previewEmailTemplate('p1', 'welcome_note', { name: 'Ada' });
    await client.testEmailTemplate('p1', 'welcome_note', { recipient: 'dev@example.com' });
    await client.deleteEmailTemplate('p1', 'welcome_copy');
    await client.listNotifications({ unread: true });
    await client.updateNotificationPreference('billing', { emailEnabled: false });
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      'GET /v1/projects/p1/messaging/smtp',
      'PUT /v1/projects/p1/messaging/smtp',
      'POST /v1/projects/p1/messaging/smtp/verify',
      'POST /v1/projects/p1/messaging/smtp/test-email',
      'PUT /v1/projects/p1/messaging/branding',
      'GET /v1/projects/p1/messaging/templates',
      'POST /v1/projects/p1/messaging/templates',
      'POST /v1/projects/p1/messaging/templates/welcome_note/duplicate',
      'POST /v1/projects/p1/messaging/templates/welcome_note/preview',
      'POST /v1/projects/p1/messaging/templates/welcome_note/test-email',
      'DELETE /v1/projects/p1/messaging/templates/welcome_copy',
      'GET /v1/notifications',
      'PATCH /v1/notifications/preferences/billing',
    ]);
    expect(JSON.parse(calls[7]!.body!)).toEqual({ key: 'welcome_copy' });
    expect(new URL(calls[11]!.url).searchParams.get('unread')).toBe('true');
  });
});

describe('MCP messaging group', () => {
  test('messaging tools registered; send/read require the service key like data tools', async () => {
    const { client, server } = await connect({ token: 't', baseUrl: 'http://127.0.0.1:1' });
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const expected of [
      'cubibase_messaging_smtp', 'cubibase_set_messaging_smtp', 'cubibase_verify_messaging_smtp',
      'cubibase_messaging_test_email', 'cubibase_delete_messaging_smtp',
      'cubibase_messaging_branding', 'cubibase_set_messaging_branding',
      'cubibase_list_messaging_system_templates', 'cubibase_list_email_templates',
      'cubibase_create_email_template', 'cubibase_update_email_template', 'cubibase_delete_email_template',
      'cubibase_preview_email_template', 'cubibase_send_email', 'cubibase_get_message', 'cubibase_list_messages',
      'cubibase_list_notifications',
    ]) {
      expect(names).toContain(expected);
    }
    // Without a service key, sending fails with the stable error code.
    const result = await client.callTool({
      name: 'cubibase_send_email',
      arguments: { projectId: 'p1', to: 'a@example.com', subject: 'Hi', text: 'Body' },
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text).code).toBe('service_key_required');
    await client.close(); await server.close();
  });

  test('cubibase_send_email passes storage attachments through to the data plane', async () => {
    const { calls, fetchImpl } = stubFetch([
      { match: '/v1/projects/p1', body: { id: 'p1', apiHostname: 'app.api.example.com' } },
      { match: '/messaging/v1/email/send', status: 202, body: { id: 'm4', status: 'queued', recipients: 1, duplicate: false } },
    ]);
    const { client, server } = await connect({ token: 't', serviceKey: 'cb_sec_x', baseUrl: 'https://api.example.com', fetchImpl });
    const result = await client.callTool({
      name: 'cubibase_send_email',
      arguments: {
        projectId: 'p1', to: 'a@example.com', subject: 'Invoice', text: 'Attached.',
        attachments: [{ bucket: 'documents', path: 'invoices/2026-11.pdf' }],
      },
    });
    expect(result.isError).toBeFalsy();
    const send = calls.find((c) => c.url.includes('/messaging/v1/email/send'))!;
    expect(JSON.parse(send.body!)).toMatchObject({
      attachments: [{ bucket: 'documents', path: 'invoices/2026-11.pdf' }],
    });
    await client.close(); await server.close();
  });

  test('read-only mode keeps messaging reads and removes writes', async () => {
    const { client, server } = await connect({ token: 't', baseUrl: 'http://127.0.0.1:1', readOnly: true });
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const banned of [
      'cubibase_send_email', 'cubibase_set_messaging_smtp', 'cubibase_create_email_template',
      'cubibase_delete_email_template', 'cubibase_set_messaging_branding', 'cubibase_messaging_test_email',
    ]) {
      expect(names).not.toContain(banned);
    }
    for (const kept of ['cubibase_messaging_smtp', 'cubibase_list_email_templates', 'cubibase_get_message', 'cubibase_list_messages', 'cubibase_preview_email_template']) {
      expect(names).toContain(kept);
    }
    await client.close(); await server.close();
  });

  test('features=messaging restricts to the messaging group', async () => {
    const { client, server } = await connect({ token: 't', baseUrl: 'http://127.0.0.1:1', features: ['messaging'] });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.length).toBe(16);
    expect(names).toContain('cubibase_send_email');
    expect(names).not.toContain('cubibase_list_projects');
    await client.close(); await server.close();
  });
});
