import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const CLI = new URL('../packages/cli/dist/index.js', import.meta.url).pathname;
const PKG_VERSION = (JSON.parse(readFileSync(new URL('../packages/cli/package.json', import.meta.url), 'utf8')) as { version: string }).version;

/** Run the built CLI with NO token in the environment. */
function run(args: string[]) {
  const env = { ...process.env };
  delete env.CUBIBASE_TOKEN;
  delete env.CUBIBASE_API_URL;
  return execFileAsync(process.execPath, [CLI, ...args], { env });
}

describe('cubibase CLI basics', () => {
  test.each([['--version'], ['-v'], ['version']])('%s prints the package version as JSON without a token', async (flag) => {
    const { stdout, stderr } = await run([flag]);
    expect(JSON.parse(stdout)).toEqual({ version: PKG_VERSION });
    expect(stderr).toBe('');
  });

  test('--version works even with extra args and no network access', async () => {
    const { stdout } = await run(['--version', '--api-url', 'http://127.0.0.1:1']);
    expect(JSON.parse(stdout).version).toBe(PKG_VERSION);
  });

  test('--help lists the version flag', async () => {
    const { stdout } = await run(['--help']);
    expect(stdout).toContain('--version');
  });

  test('without a token, commands still fail with the token error — not "Unknown command"', async () => {
    await expect(run(['definitely-not-a-command'])).rejects.toMatchObject({
      stderr: expect.stringContaining('CUBIBASE_TOKEN is required'),
    });
  });

  test('with a token, an unknown command reports Unknown command', async () => {
    const env = { ...process.env, CUBIBASE_TOKEN: 'cb_pat_unit_test' };
    await expect(execFileAsync(process.execPath, [CLI, 'definitely-not-a-command'], { env })).rejects.toMatchObject({
      stderr: expect.stringContaining('Unknown command'),
    });
  });
});

/** Requests the CLI sent to a local stand-in for the control API. */
interface Recorded {
  method: string;
  url: string;
  body: unknown;
}

describe('cubibase CLI routing', () => {
  let server: Server;
  let baseUrl = '';
  let recorded: Recorded[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        recorded.push({ method: req.method ?? '', url: req.url ?? '', body: text ? JSON.parse(text) : undefined });
        if (req.method === 'DELETE') {
          res.writeHead(204).end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    recorded = [];
  });

  function call(args: string[]) {
    const env = { ...process.env, CUBIBASE_TOKEN: 'cb_pat_unit_test', CUBIBASE_API_URL: baseUrl };
    return execFileAsync(process.execPath, [CLI, ...args], { env });
  }

  test('sql <projectId> sends the statement to that project', async () => {
    await call(['sql', 'proj_x', 'select', '1']);
    expect(recorded).toEqual([{ method: 'POST', url: '/v1/projects/proj_x/sql', body: { sql: 'select 1' } }]);
  });

  test('exposure <projectId> <table> targets the table', async () => {
    await call(['exposure', 'proj_x', 'notes', '--select', 'true']);
    expect(recorded[0]).toMatchObject({ method: 'POST', url: '/v1/projects/proj_x/tables/notes/exposure' });
  });

  test('rpc create and rpc drop take the project id after the subcommand', async () => {
    await call([
      'rpc', 'create', 'proj_x', '--name', 'handle_new_user', '--return-type', 'trigger',
      '--language', 'plpgsql', '--security', 'DEFINER', '--body', 'BEGIN RETURN NULL; END;',
    ]);
    expect(recorded[0]).toMatchObject({
      method: 'POST',
      url: '/v1/projects/proj_x/sql-functions',
      body: { name: 'handle_new_user', returnType: 'trigger', security: 'DEFINER' },
    });
    await call(['rpc', 'drop', 'proj_x', 'handle_new_user']);
    expect(recorded[1]).toMatchObject({ method: 'DELETE', url: '/v1/projects/proj_x/sql-functions/handle_new_user' });
  });

  test('triggers on auth tables pass the schema', async () => {
    await call([
      'triggers', 'create', 'proj_x', '--schema', 'auth', '--table', 'users', '--name', 'on_signup',
      '--events', 'INSERT', '--timing', 'AFTER', '--function', 'handle_new_user',
    ]);
    expect(recorded[0]).toMatchObject({
      method: 'POST',
      url: '/v1/projects/proj_x/db-triggers',
      body: { schema: 'auth', table: 'users', name: 'on_signup', events: ['INSERT'], timing: 'AFTER' },
    });
    await call(['triggers', 'enable', 'proj_x', 'users', 'on_signup', '--enabled', 'false', '--schema', 'auth']);
    expect(recorded[1]).toMatchObject({
      method: 'POST',
      url: '/v1/projects/proj_x/tables/users/triggers/on_signup/enabled?schema=auth',
      body: { enabled: false },
    });
    await call(['triggers', 'drop', 'proj_x', 'users', 'on_signup', '--schema', 'auth']);
    expect(recorded[2]).toMatchObject({
      method: 'DELETE',
      url: '/v1/projects/proj_x/tables/users/triggers/on_signup?schema=auth',
    });
  });

  test('policies create accepts the owner role', async () => {
    await call([
      'policies', 'create', 'proj_x', '--table', 'profiles', '--name', 'profiles_from_auth',
      '--command', 'INSERT', '--roles', 'owner', '--with-check', 'true',
    ]);
    expect(recorded[0]).toMatchObject({
      url: '/v1/projects/proj_x/policies',
      body: { table: 'profiles', command: 'INSERT', roles: ['owner'], withCheck: 'true' },
    });
  });
});
