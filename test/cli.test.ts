import { describe, expect, test } from 'vitest';
import { execFile } from 'node:child_process';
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
