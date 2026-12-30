#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { ControlClient, DataClient, CubiBaseError, type TableInput } from '@cubibasehq/client';
import { checkDatabase, importCsv, ImportNotDone, runDatabase, type DatabaseImportFlags } from './import/commands.js';

/** Version from the CLI's own package.json (dist/../package.json); JSON output like every command. */
function cliVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string };
  return pkg.version ?? 'unknown';
}

const HELP = `cubibase — CubiBase CLI (JSON output; built for humans and agents)

Basics:
  --version | -v | version          print {"version":"..."} (no token needed)
  --help | -h                       this help

Auth:
  CUBIBASE_TOKEN     personal access token (cb_pat_...) — create in console: Account → Access tokens
  CUBIBASE_API_URL   control plane URL (default https://api.cubibase.com)

Projects:
  whoami
  projects list
  projects get <projectId>
  projects create --name <name> [--slug <slug>]
  projects update <projectId> [--name <name>] [--region <region>]

Database:
  schemas create <projectId> --name <schema>
  tables list <projectId> [--schema public]
  tables create <projectId> --name <table> --columns '<json array>' [--schema <schema>] [--rls-user-column <col>]
      [--primary-key a,b] [--unique '<json>'] [--foreign-keys '<json>'] [--indexes '<json>']
  tables add-column <projectId> <table> --column '<json object>' [--schema <schema>]
  tables drop-column <projectId> <table> <column> [--schema <schema>]
  rows list <projectId> <table> [--limit N] [--offset N] [--order col.asc] [--filter col=op.value ...] [--filter 'or=(col.eq.a,col.eq.b)']
  rows insert <projectId> <table> --values '<json object>'
  rows update <projectId> <table> <id> --values '<json object>'
  rows delete <projectId> <table> <id>
  sql <projectId> '<read-only statement>'
  rpc create <projectId> --name <fn> --return-type <type> --body '<sql>' [--args '<json array>'] [--language sql|plpgsql] [--security INVOKER|DEFINER] [--replace] [--setof] [--api-execute]
  rpc drop <projectId> <name> [--args 'integer, text']
  exposure <projectId> <table> --select true|false --insert true|false --update true|false --delete true|false
  policies list <projectId>
  policies create <projectId> --table <t> --name <p> [--command SELECT] [--roles api,sql,owner] [--using '<expr>'] [--with-check '<expr>']
  policies drop <projectId> <table> <policy>
  triggers list <projectId>
  triggers create <projectId> --table <t> --name <tr> --events INSERT,UPDATE --function <fn> [--schema public|<schema>|auth] [--timing BEFORE|AFTER] [--level ROW|STATEMENT]
  triggers enable <projectId> <table> <trigger> --enabled true|false [--schema <schema>]
  triggers drop <projectId> <table> <trigger> [--schema <schema>]
  indexes list <projectId> [--schema <schema>]
  indexes create <projectId> --table <t> --name <idx> [--columns '<json array>'] [--method btree] [--unique] [--expression '<expr>'] [--where '<expr>'] [--schema <schema>]
  indexes drop <projectId> <name> [--schema <schema>]
  types list <projectId> [--schema <schema>]
  types enum <projectId> --name <type> --labels a,b,c [--schema <schema>]
  types composite <projectId> --name <type> --attributes '<json array>' [--schema <schema>]
  types add-label <projectId> <type> --label <label> [--before <l>] [--after <l>] [--schema <schema>]
  types drop <projectId> <name> [--schema <schema>]
  views list <projectId>
  views create <projectId> --name <view> --query '<select>' [--materialized] [--replace] [--api-select]
  views refresh <projectId> <name>
  views drop <projectId> <name>

Import (an existing PostgreSQL database, or a CSV file):
  SOURCE_DATABASE_URL   postgresql://user:password@host:5432/database — read on this computer, never sent to CubiBase
  import check <projectId> [--schema <schema> ...] [--exclude <schema.table> ...] [--map old=new ...] [--unsupported text|skip]
      [--source-env <VARIABLE>] [--ca-file <pem>] [--tls verify|off]
      what would be imported, renamed, converted, or left out; changes nothing
  import run <projectId> (same options)
      copies every table and row in one go: complete, or nothing at all
  import csv <projectId> --file <file.csv> [--create <new table> | --table <existing table>] [--schema <schema>]
      [--map "Header=column" ...] [--skip "Header" ...] [--columns '<json array>'] [--delimiter ';'] [--check]
  import list <projectId>
  import status <projectId> <importId>
  import cancel <projectId> <importId>
    (--map takes schemas: billing=public, and tables: public.OldName=new_name)

Storage:
  storage usage <projectId>
  storage buckets <projectId>
  storage create-bucket <projectId> --name <bucket> [--public true|false] [--size-limit N] [--mime-types '["image/png"]']
  storage update-bucket <projectId> <bucket> [--public true|false] [--size-limit N] [--mime-types '<json array>']
  storage delete-bucket <projectId> <bucket>
  storage ls <projectId> --bucket <bucket> [--prefix p] [--search s] [--limit N] [--offset N]
  storage upload <projectId> --bucket <bucket> --path <object/path> --file <local file> [--mime-type t] [--overwrite]
    (in a private bucket, an end user sees the file only when --path starts with their user id: <userId>/invoice.pdf)
  storage mv <projectId> <objectId> --to <new/path>
    (same bucket; a path that starts with a user id gives the file to that user)
  storage rm <projectId> <objectId>
  storage sign <projectId> <objectId> [--expires-in N]

Functions:
  functions templates
  functions usage <projectId>
  functions list <projectId>
  functions get <projectId> <idOrName>
  functions create <projectId> --name <fn> [--file <source.ts>] [--source '<code>'] [--template <id>] [--language typescript|javascript] [--http-auth public|jwt|api_key|internal] [--timeout N] [--memory N]
  functions update <projectId> <idOrName> [--file <source.ts>] [--source '<code>'] [--enabled true|false] [--http-auth ...] [--timeout N] [--memory N]
  functions delete <projectId> <idOrName>
  functions deploy <projectId> <idOrName>
  functions deployments <projectId> <idOrName>
  functions activate <projectId> <idOrName> <deploymentId>
  functions secret-set <projectId> <idOrName> --name <NAME> --value <value>
  functions secret-rm <projectId> <idOrName> <name>
  functions trigger-add <projectId> <idOrName> --kind http|database|storage|schedule [--config '<json>'] [--enabled true|false]
  functions trigger-update <projectId> <idOrName> <triggerId> [--config '<json>'] [--enabled true|false]
  functions trigger-rm <projectId> <idOrName> <triggerId>
  functions test <projectId> <idOrName> [--method POST] [--path ''] [--headers '<json>'] [--body '<string>'] [--event '<json>']
  functions executions <projectId> [--function-id id] [--trigger kind] [--status s] [--limit N]
  functions execution <projectId> <executionId>

Platform:
  keys list <projectId>
  keys create <projectId> --kind publishable|secret [--name n]
  keys revoke <projectId> <keyId>
  logs requests <projectId> [--status N] [--error-code code] [--limit N]
  logs audit <projectId> [--action name] [--limit N]
  usage
  additional-usage                  (read-only V4.5 overage settings, costs, invoice preview)
  tokens list                       (requires an interactive session JWT, not a PAT)

Messaging (project email: SMTP provider, branding, templates):
  messaging smtp <projectId>
  messaging smtp-set <projectId> --host <host> --port 465|587 --tls tls|starttls --username <u> --password <p> --sender-email <e> [--sender-name <n>] [--reply-to <e>]
  messaging smtp-verify <projectId>
  messaging smtp-test <projectId> [--recipient <email>]
  messaging smtp-rm <projectId>
  messaging branding <projectId>
  messaging branding-set <projectId> [--app-name <n>] [--logo-url <url>] [--brand-color '#RRGGBB'] [--header-text <t>] [--footer-text <t>] [--website-url <url>] [--support-email <e>]
  messaging branding-rm <projectId>
  messaging system-templates <projectId>
  messaging templates <projectId>
  messaging template-get <projectId> <idOrKey>
  messaging template-create <projectId> --key <key> --name <name> --subject '<subject>' --text '<body>' [--html '<plain text>']
  messaging template-update <projectId> <idOrKey> [--name <n>] [--subject '<s>'] [--text '<t>'] [--html '<t>']
  messaging template-rm <projectId> <idOrKey>
  messaging template-duplicate <projectId> <idOrKey> --key <newKey>
  messaging template-preview <projectId> <idOrKey> [--variables '<json object>']
  messaging template-test <projectId> <idOrKey> [--recipient <email>] [--variables '<json object>']
  messaging send <projectId> --to <email[,email...]> --subject '<s>' --text '<body>' [--cc <emails>] [--bcc <emails>] [--template <key> --variables '<json>'] [--attach <bucket>/<path>[=<filename>] ...] [--idempotency-key <k>]
    (--attach references an object already in project Storage, e.g. --attach documents/invoices/2026-11.pdf=invoice.pdf; repeat up to 5; 10 MB/file, 20 MB total; requires SMTP)
  messaging messages <projectId> [--status queued|processing|accepted|failed|unknown|cancelled] [--limit N]
  messaging message <projectId> <messageId>
  (send/messages/message use the project SECRET key: CUBIBASE_SERVICE_KEY=cb_sec_...; without SMTP only verified team members can receive mail)

Notifications (your account notification center):
  notifications list [--category <c>] [--unread] [--limit N]
  notifications unread
  notifications read <notificationId> | notifications read-all
  notifications preferences
  notifications preference <category> [--email true|false] [--inapp true|false]

Errors print JSON {"error":{code,message,status,retryAfterSeconds}} to stderr; exit code 1.
On 429, wait retryAfterSeconds before retrying.
`;

interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
  multi: Record<string, string[]>;
}

const REPEATABLE = new Set(['filter', 'attach', 'schema', 'exclude', 'map', 'skip']);

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const multi: Record<string, string[]> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
        if (REPEATABLE.has(key)) (multi[key] ??= []).push(next);
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags, multi };
}

/** Commands matched on their first word alone (see the dispatch switch). */
const SINGLE_WORD_COMMANDS = new Set(['sql', 'exposure', 'whoami', 'usage', 'additional-usage']);

function need(value: string | undefined, what: string): string {
  if (!value) throw new Error(`Missing ${what}. Run "cubibase --help".`);
  return value;
}

function jsonFlag(flags: ParsedArgs['flags'], key: string): unknown {
  const raw = flags[key];
  if (typeof raw !== 'string') throw new Error(`--${key} expects a JSON value`);
  return JSON.parse(raw);
}

function boolFlag(flags: ParsedArgs['flags'], key: string, fallback = false): boolean {
  const raw = flags[key];
  if (raw === undefined) return fallback;
  if (raw === true || raw === 'true') return true;
  if (raw === false || raw === 'false') return false;
  throw new Error(`--${key} expects true or false`);
}

function numFlag(flags: ParsedArgs['flags'], key: string): number | undefined {
  const raw = flags[key];
  if (raw === undefined || raw === true) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`--${key} expects a number`);
  return value;
}

function sourceFlag(flags: ParsedArgs['flags']): string | undefined {
  if (typeof flags.file === 'string') return readFileSync(flags.file, 'utf8');
  if (typeof flags.source === 'string') return flags.source;
  return undefined;
}

function addressList(value: string): string | string[] {
  const parts = value.split(',').map((part) => part.trim()).filter(Boolean);
  return parts.length === 1 ? parts[0]! : parts;
}

/**
 * --attach <bucket>/<path>[=<filename>] (repeatable). References an object
 * already in project Storage; the engine reads the bytes at delivery.
 */
function parseAttachFlags(values: string[] | undefined): Array<{ bucket: string; path: string; filename?: string }> | undefined {
  if (!values?.length) return undefined;
  return values.map((value) => {
    const eq = value.indexOf('=');
    const ref = eq >= 0 ? value.slice(0, eq) : value;
    const filename = eq >= 0 ? value.slice(eq + 1) : undefined;
    const slash = ref.indexOf('/');
    if (slash < 1 || slash === ref.length - 1) {
      throw new Error(`--attach expects <bucket>/<path>[=<filename>], got "${value}"`);
    }
    return {
      bucket: ref.slice(0, slash),
      path: ref.slice(slash + 1),
      ...(filename ? { filename } : {}),
    };
  });
}

/** Repeated old=new flags. The last "=" splits, so headers may contain one. */
function mapFlag(values: string[] | undefined): Record<string, string> | undefined {
  if (!values?.length) return undefined;
  return Object.fromEntries(
    values.map((value) => {
      const at = value.lastIndexOf('=');
      if (at < 1 || at === value.length - 1) throw new Error(`--map expects old=new, got "${value}"`);
      return [value.slice(0, at), value.slice(at + 1)];
    }),
  );
}

function databaseImportFlags(flags: ParsedArgs['flags'], multi: ParsedArgs['multi']): DatabaseImportFlags {
  const variable = typeof flags['source-env'] === 'string' ? flags['source-env'] : 'SOURCE_DATABASE_URL';
  if (flags.source !== undefined) {
    throw new Error('Put the source URL in the SOURCE_DATABASE_URL environment variable. On the command line, its password would stay in your shell history.');
  }
  const url = process.env[variable];
  if (!url) throw new Error(`${variable} is required: postgresql://user:password@host:5432/database. It is read on this computer and never sent to CubiBase.`);
  const unsupported = flags.unsupported;
  if (unsupported !== undefined && unsupported !== 'text' && unsupported !== 'skip') throw new Error('--unsupported expects text or skip');
  const tls = flags.tls;
  if (tls !== undefined && tls !== 'verify' && tls !== 'off') throw new Error('--tls expects verify or off');
  return {
    source: { url, caFile: flags['ca-file'] as string | undefined, tls },
    schemas: multi.schema,
    options: { map: mapFlag(multi.map), exclude: multi.exclude, unsupported },
  };
}

/** Messaging data-plane client: the project SECRET key, never a PAT. */
function messagingDataClient(apiHostname: string): DataClient {
  const serviceKey = process.env.CUBIBASE_SERVICE_KEY;
  if (!serviceKey) {
    throw new Error('CUBIBASE_SERVICE_KEY (cb_sec_...) is required for messaging send/messages/message. Create a secret key in the console under project → API keys.');
  }
  const base = process.env.CUBIBASE_API_URL ?? 'https://api.cubibase.com';
  const scheme = base.startsWith('http://') ? 'http' : 'https';
  return new DataClient({ baseUrl: `${scheme}://${apiHostname}`, token: serviceKey });
}

const MIME_BY_EXT: Record<string, string> = {
  '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json', '.csv': 'text/csv',
  '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.pdf': 'application/pdf', '.zip': 'application/zip', '.wasm': 'application/wasm',
};

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    return;
  }
  // Version needs no token and no network; JSON like every other command.
  if (argv.includes('--version') || argv.includes('-v') || argv[0] === 'version') {
    process.stdout.write(`${JSON.stringify({ version: cliVersion() }, null, 2)}\n`);
    return;
  }
  const token = process.env.CUBIBASE_TOKEN;
  if (!token) {
    throw new Error('CUBIBASE_TOKEN is required. Create a personal access token in the console (Account → Access tokens).');
  }
  const client = new ControlClient({ baseUrl: process.env.CUBIBASE_API_URL, token });
  const { positional, flags, multi } = parseArgs(argv);
  const [command, sub, ...rest] = positional;

  // Single-word commands take their arguments straight after the command
  // (`sql <projectId> '<statement>'`), so their key must not include `sub`.
  const key = SINGLE_WORD_COMMANDS.has(command ?? '') ? command! : `${command} ${sub ?? ''}`.trim();
  let result: unknown;
  switch (key) {
    case 'whoami':
      result = await client.me();
      break;

    // ---- Projects ----
    case 'projects list':
      result = await client.listProjects();
      break;
    case 'projects get':
      result = await client.getProject(need(rest[0], 'projectId'));
      break;
    case 'projects create':
      result = await client.createProject({
        name: need(flags.name as string | undefined, '--name'),
        slug: flags.slug as string | undefined,
      });
      break;
    case 'projects update':
      result = await client.updateProject(need(rest[0], 'projectId'), {
        name: flags.name as string | undefined,
        region: flags.region as string | undefined,
      });
      break;

    // ---- Tables & columns ----
    case 'tables list':
      result = await client.listTables(need(rest[0], 'projectId'), (flags.schema as string) ?? 'public');
      break;
    case 'tables create':
      result = await client.createTable(need(rest[0], 'projectId'), {
        name: need(flags.name as string | undefined, '--name'),
        schema: flags.schema as string | undefined,
        columns: jsonFlag(flags, 'columns') as Array<{ name: string; type: string }>,
        rlsUserColumn: flags['rls-user-column'] as string | undefined,
        primaryKey: typeof flags['primary-key'] === 'string' ? flags['primary-key'].split(',') : undefined,
        unique: flags.unique ? (jsonFlag(flags, 'unique') as TableInput['unique']) : undefined,
        foreignKeys: flags['foreign-keys'] ? (jsonFlag(flags, 'foreign-keys') as TableInput['foreignKeys']) : undefined,
        indexes: flags.indexes ? (jsonFlag(flags, 'indexes') as TableInput['indexes']) : undefined,
      });
      break;
    case 'tables add-column':
      result = await client.addColumn(
        need(rest[0], 'projectId'),
        need(rest[1], 'table'),
        jsonFlag(flags, 'column') as { name: string; type: string },
        flags.schema as string | undefined,
      );
      break;
    case 'tables drop-column':
      await client.dropColumn(need(rest[0], 'projectId'), need(rest[1], 'table'), need(rest[2], 'column'), flags.schema as string | undefined);
      result = { dropped: true };
      break;

    // ---- Rows & SQL ----
    case 'rows list': {
      const filters: Record<string, string> = {};
      for (const filter of multi.filter ?? []) {
        const eq = filter.indexOf('=');
        if (eq < 1) throw new Error(`--filter expects column=op.value (or or=(...)/and=(...)), got "${filter}"`);
        filters[filter.slice(0, eq)] = filter.slice(eq + 1);
      }
      result = await client.listRows(need(rest[0], 'projectId'), need(rest[1], 'table'), {
        limit: numFlag(flags, 'limit'),
        offset: numFlag(flags, 'offset'),
        order: flags.order as string | undefined,
        ...filters,
      });
      break;
    }
    case 'rows insert':
      result = await client.insertRow(
        need(rest[0], 'projectId'),
        need(rest[1], 'table'),
        jsonFlag(flags, 'values') as Record<string, unknown>,
      );
      break;
    case 'rows update':
      result = await client.updateRow(
        need(rest[0], 'projectId'),
        need(rest[1], 'table'),
        need(rest[2], 'row id'),
        jsonFlag(flags, 'values') as Record<string, unknown>,
      );
      break;
    case 'rows delete':
      result = await client.deleteRow(need(rest[0], 'projectId'), need(rest[1], 'table'), need(rest[2], 'row id'));
      break;
    case 'sql':
      result = await client.runSql(need(sub, 'projectId'), need(rest.join(' '), 'SQL statement'));
      break;
    case 'rpc create':
      result = await client.createSqlFunction(need(rest[0], 'projectId'), {
        name: need(flags.name as string | undefined, '--name'),
        returnType: need(flags['return-type'] as string | undefined, '--return-type'),
        body: need(flags.body as string | undefined, '--body'),
        arguments: flags.args ? (jsonFlag(flags, 'args') as Array<{ name: string; type: string }>) : undefined,
        language: flags.language as 'sql' | 'plpgsql' | undefined,
        security: flags.security as 'INVOKER' | 'DEFINER' | undefined,
        replace: flags.replace === undefined ? undefined : boolFlag(flags, 'replace'),
        returnsSetof: boolFlag(flags, 'setof'),
        apiExecute: boolFlag(flags, 'api-execute'),
      });
      break;
    case 'rpc drop':
      await client.dropSqlFunction(need(rest[0], 'projectId'), need(rest[1], 'function name'), flags.args as string | undefined);
      result = { dropped: true };
      break;
    case 'exposure':
      result = await client.setExposure(need(sub, 'projectId'), need(rest[0], 'table'), {
        select: boolFlag(flags, 'select'),
        insert: boolFlag(flags, 'insert'),
        update: boolFlag(flags, 'update'),
        delete: boolFlag(flags, 'delete'),
      });
      break;

    // ---- Policies ----
    case 'policies list':
      result = await client.listPolicies(need(rest[0], 'projectId'));
      break;
    case 'policies create':
      result = await client.createPolicy(need(rest[0], 'projectId'), {
        table: need(flags.table as string | undefined, '--table'),
        name: need(flags.name as string | undefined, '--name'),
        command: flags.command as string | undefined,
        roles: typeof flags.roles === 'string' ? (flags.roles.split(',') as Array<'api' | 'sql' | 'owner'>) : undefined,
        using: flags.using as string | undefined,
        withCheck: flags['with-check'] as string | undefined,
      });
      break;
    case 'policies drop':
      await client.dropPolicy(need(rest[0], 'projectId'), need(rest[1], 'table'), need(rest[2], 'policy'));
      result = { dropped: true };
      break;

    // ---- Database triggers ----
    case 'triggers list':
      result = await client.listDbTriggers(need(rest[0], 'projectId'));
      break;
    case 'triggers create':
      result = await client.createDbTrigger(need(rest[0], 'projectId'), {
        schema: flags.schema as string | undefined,
        table: need(flags.table as string | undefined, '--table'),
        name: need(flags.name as string | undefined, '--name'),
        events: need(flags.events as string | undefined, '--events').split(',') as Array<'INSERT' | 'UPDATE' | 'DELETE' | 'TRUNCATE'>,
        function: need(flags.function as string | undefined, '--function'),
        timing: flags.timing as 'BEFORE' | 'AFTER' | 'INSTEAD OF' | undefined,
        level: flags.level as 'ROW' | 'STATEMENT' | undefined,
        when: flags.when as string | undefined,
      });
      break;
    case 'triggers enable':
      result = await client.setDbTriggerEnabled(
        need(rest[0], 'projectId'), need(rest[1], 'table'), need(rest[2], 'trigger'), boolFlag(flags, 'enabled', true),
        flags.schema as string | undefined,
      );
      break;
    case 'triggers drop':
      await client.dropDbTrigger(
        need(rest[0], 'projectId'), need(rest[1], 'table'), need(rest[2], 'trigger'), flags.schema as string | undefined,
      );
      result = { dropped: true };
      break;

    // ---- Indexes ----
    case 'indexes list':
      result = await client.listIndexes(need(rest[0], 'projectId'), flags.schema as string | undefined);
      break;
    case 'indexes create':
      result = await client.createIndex(need(rest[0], 'projectId'), {
        schema: flags.schema as string | undefined,
        table: need(flags.table as string | undefined, '--table'),
        name: need(flags.name as string | undefined, '--name'),
        columns: flags.columns ? (jsonFlag(flags, 'columns') as Array<{ column: string }>) : undefined,
        method: flags.method as string | undefined,
        unique: boolFlag(flags, 'unique'),
        expression: flags.expression as string | undefined,
        where: flags.where as string | undefined,
      });
      break;
    case 'indexes drop':
      await client.dropIndex(need(rest[0], 'projectId'), need(rest[1], 'index name'), flags.schema as string | undefined);
      result = { dropped: true };
      break;

    // ---- Types ----
    case 'schemas create':
      result = await client.createSchema(need(rest[0], 'projectId'), { name: need(flags.name as string | undefined, '--name') });
      break;
    case 'types list':
      result = await client.listTypes(need(rest[0], 'projectId'), flags.schema as string | undefined);
      break;
    case 'types enum':
      result = await client.createEnumType(need(rest[0], 'projectId'), {
        schema: flags.schema as string | undefined,
        name: need(flags.name as string | undefined, '--name'),
        labels: need(flags.labels as string | undefined, '--labels').split(','),
      });
      break;
    case 'types composite':
      result = await client.createCompositeType(need(rest[0], 'projectId'), {
        schema: flags.schema as string | undefined,
        name: need(flags.name as string | undefined, '--name'),
        attributes: jsonFlag(flags, 'attributes') as Array<{ name: string; type: string }>,
      });
      break;
    case 'types add-label':
      result = await client.addTypeLabel(need(rest[0], 'projectId'), need(rest[1], 'type name'), {
        label: need(flags.label as string | undefined, '--label'),
        before: flags.before as string | undefined,
        after: flags.after as string | undefined,
      }, flags.schema as string | undefined);
      break;
    case 'types drop':
      await client.dropType(need(rest[0], 'projectId'), need(rest[1], 'type name'), flags.schema as string | undefined);
      result = { dropped: true };
      break;

    // ---- Views ----
    case 'views list':
      result = await client.listViews(need(rest[0], 'projectId'));
      break;
    case 'views create':
      result = await client.createView(need(rest[0], 'projectId'), {
        name: need(flags.name as string | undefined, '--name'),
        query: need(flags.query as string | undefined, '--query'),
        materialized: boolFlag(flags, 'materialized'),
        replace: boolFlag(flags, 'replace'),
        apiSelect: boolFlag(flags, 'api-select'),
      });
      break;
    case 'views refresh':
      result = await client.refreshView(need(rest[0], 'projectId'), need(rest[1], 'view name'));
      break;
    case 'views drop':
      await client.dropView(need(rest[0], 'projectId'), need(rest[1], 'view name'));
      result = { dropped: true };
      break;

    // ---- Import ----
    case 'import check':
      result = await checkDatabase(client, need(rest[0], 'projectId'), databaseImportFlags(flags, multi));
      if (!(result as { ok: boolean }).ok) process.exitCode = 1;
      break;
    case 'import run':
      result = await runDatabase(client, need(rest[0], 'projectId'), databaseImportFlags(flags, multi));
      break;
    case 'import csv':
      result = await importCsv(client, need(rest[0], 'projectId'), {
        file: need(flags.file as string | undefined, '--file'),
        schema: flags.schema as string | undefined,
        table: flags.table as string | undefined,
        create: flags.create as string | undefined,
        delimiter: flags.delimiter as string | undefined,
        map: mapFlag(multi.map),
        skip: multi.skip,
        columns: flags.columns ? (jsonFlag(flags, 'columns') as TableInput['columns']) : undefined,
        check: boolFlag(flags, 'check'),
      });
      break;
    case 'import list':
      result = await client.listImports(need(rest[0], 'projectId'));
      break;
    case 'import status':
      result = await client.getImport(need(rest[0], 'projectId'), need(rest[1], 'importId'));
      break;
    case 'import cancel':
      result = await client.cancelImport(need(rest[0], 'projectId'), need(rest[1], 'importId'));
      break;

    // ---- Storage ----
    case 'storage usage':
      result = await client.storageUsage(need(rest[0], 'projectId'));
      break;
    case 'storage buckets':
      result = await client.listBuckets(need(rest[0], 'projectId'));
      break;
    case 'storage create-bucket':
      result = await client.createBucket(need(rest[0], 'projectId'), {
        name: need(flags.name as string | undefined, '--name'),
        public: boolFlag(flags, 'public'),
        fileSizeLimitBytes: numFlag(flags, 'size-limit'),
        allowedMimeTypes: flags['mime-types'] ? (jsonFlag(flags, 'mime-types') as string[]) : undefined,
      });
      break;
    case 'storage update-bucket':
      result = await client.updateBucket(need(rest[0], 'projectId'), need(rest[1], 'bucket'), {
        ...(flags.public !== undefined ? { public: boolFlag(flags, 'public') } : {}),
        ...(flags['size-limit'] !== undefined ? { fileSizeLimitBytes: numFlag(flags, 'size-limit') } : {}),
        ...(flags['mime-types'] !== undefined ? { allowedMimeTypes: jsonFlag(flags, 'mime-types') as string[] } : {}),
      });
      break;
    case 'storage delete-bucket':
      result = await client.deleteBucket(need(rest[0], 'projectId'), need(rest[1], 'bucket'));
      break;
    case 'storage ls':
      result = await client.listObjects(need(rest[0], 'projectId'), {
        bucket: need(flags.bucket as string | undefined, '--bucket'),
        prefix: flags.prefix as string | undefined,
        search: flags.search as string | undefined,
        limit: numFlag(flags, 'limit'),
        offset: numFlag(flags, 'offset'),
      });
      break;
    case 'storage upload': {
      const file = need(flags.file as string | undefined, '--file');
      const content = new Uint8Array(readFileSync(file));
      const ext = file.slice(file.lastIndexOf('.')).toLowerCase();
      result = await client.uploadFile(need(rest[0], 'projectId'), {
        bucket: need(flags.bucket as string | undefined, '--bucket'),
        path: need(flags.path as string | undefined, '--path'),
        content,
        mimeType: (flags['mime-type'] as string | undefined) ?? MIME_BY_EXT[ext] ?? 'application/octet-stream',
        fileName: basename(file),
        overwrite: boolFlag(flags, 'overwrite'),
      });
      break;
    }
    case 'storage mv':
      result = await client.moveObject(need(rest[0], 'projectId'), need(rest[1], 'objectId'), need(flags.to as string | undefined, '--to'));
      break;
    case 'storage rm':
      result = await client.deleteObject(need(rest[0], 'projectId'), need(rest[1], 'objectId'));
      break;
    case 'storage sign':
      result = await client.signObjectUrl(need(rest[0], 'projectId'), need(rest[1], 'objectId'), numFlag(flags, 'expires-in'));
      break;

    // ---- Functions ----
    case 'functions templates':
      result = await client.functionTemplates();
      break;
    case 'functions usage':
      result = await client.functionsUsage(need(rest[0], 'projectId'));
      break;
    case 'functions list':
      result = await client.listFunctions(need(rest[0], 'projectId'));
      break;
    case 'functions get':
      result = await client.getFunction(need(rest[0], 'projectId'), need(rest[1], 'function id or name'));
      break;
    case 'functions create':
      result = await client.createFunction(need(rest[0], 'projectId'), {
        name: need(flags.name as string | undefined, '--name'),
        description: flags.description as string | undefined,
        language: flags.language as 'typescript' | 'javascript' | undefined,
        sourceCode: sourceFlag(flags),
        templateId: flags.template as string | undefined,
        httpAuthMode: flags['http-auth'] as 'public' | 'jwt' | 'api_key' | 'internal' | undefined,
        timeoutSeconds: numFlag(flags, 'timeout'),
        memoryMb: numFlag(flags, 'memory'),
      });
      break;
    case 'functions update':
      result = await client.updateFunction(need(rest[0], 'projectId'), need(rest[1], 'function id or name'), {
        description: flags.description as string | undefined,
        language: flags.language as 'typescript' | 'javascript' | undefined,
        sourceCode: sourceFlag(flags),
        ...(flags.enabled !== undefined ? { enabled: boolFlag(flags, 'enabled') } : {}),
        httpAuthMode: flags['http-auth'] as 'public' | 'jwt' | 'api_key' | 'internal' | undefined,
        timeoutSeconds: numFlag(flags, 'timeout'),
        memoryMb: numFlag(flags, 'memory'),
      });
      break;
    case 'functions delete':
      result = await client.deleteFunction(need(rest[0], 'projectId'), need(rest[1], 'function id or name'));
      break;
    case 'functions deploy':
      result = await client.deployFunction(need(rest[0], 'projectId'), need(rest[1], 'function id or name'));
      break;
    case 'functions deployments':
      result = await client.listDeployments(need(rest[0], 'projectId'), need(rest[1], 'function id or name'));
      break;
    case 'functions activate':
      result = await client.activateDeployment(need(rest[0], 'projectId'), need(rest[1], 'function id or name'), need(rest[2], 'deploymentId'));
      break;
    case 'functions secret-set':
      result = await client.setFunctionSecret(
        need(rest[0], 'projectId'), need(rest[1], 'function id or name'),
        need(flags.name as string | undefined, '--name'), need(flags.value as string | undefined, '--value'),
      );
      break;
    case 'functions secret-rm':
      result = await client.deleteFunctionSecret(need(rest[0], 'projectId'), need(rest[1], 'function id or name'), need(rest[2], 'secret name'));
      break;
    case 'functions trigger-add':
      result = await client.createFunctionTrigger(need(rest[0], 'projectId'), need(rest[1], 'function id or name'), {
        kind: need(flags.kind as string | undefined, '--kind') as 'http' | 'database' | 'storage' | 'schedule',
        enabled: flags.enabled !== undefined ? boolFlag(flags, 'enabled') : undefined,
        config: flags.config ? (jsonFlag(flags, 'config') as Record<string, unknown>) : undefined,
      });
      break;
    case 'functions trigger-update':
      result = await client.updateFunctionTrigger(
        need(rest[0], 'projectId'), need(rest[1], 'function id or name'), need(rest[2], 'triggerId'),
        {
          ...(flags.enabled !== undefined ? { enabled: boolFlag(flags, 'enabled') } : {}),
          ...(flags.config !== undefined ? { config: jsonFlag(flags, 'config') as Record<string, unknown> } : {}),
        },
      );
      break;
    case 'functions trigger-rm':
      result = await client.deleteFunctionTrigger(need(rest[0], 'projectId'), need(rest[1], 'function id or name'), need(rest[2], 'triggerId'));
      break;
    case 'functions test':
      result = await client.testFunction(need(rest[0], 'projectId'), need(rest[1], 'function id or name'), {
        method: flags.method as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | undefined,
        path: flags.path as string | undefined,
        headers: flags.headers ? (jsonFlag(flags, 'headers') as Record<string, string>) : undefined,
        body: flags.body as string | undefined,
        event: flags.event ? (jsonFlag(flags, 'event') as Record<string, unknown>) : undefined,
      });
      break;
    case 'functions executions':
      result = await client.functionExecutions(need(rest[0], 'projectId'), {
        functionId: flags['function-id'] as string | undefined,
        trigger: flags.trigger as string | undefined,
        status: flags.status as string | undefined,
        limit: numFlag(flags, 'limit'),
        offset: numFlag(flags, 'offset'),
      });
      break;
    case 'functions execution':
      result = await client.functionExecution(need(rest[0], 'projectId'), need(rest[1], 'executionId'));
      break;

    // ---- Platform ----
    case 'keys list':
      result = await client.listApiKeys(need(rest[0], 'projectId'));
      break;
    case 'keys create':
      result = await client.createApiKey(
        need(rest[0], 'projectId'),
        need(flags.kind as string | undefined, '--kind') as 'publishable' | 'secret',
        (flags.name as string | undefined) ?? 'secret',
      );
      break;
    case 'keys revoke':
      await client.revokeApiKey(need(rest[0], 'projectId'), need(rest[1], 'keyId'));
      result = { revoked: true };
      break;
    case 'logs requests':
      result = await client.requestLogs(need(rest[0], 'projectId'), {
        status: numFlag(flags, 'status'),
        errorCode: flags['error-code'] as string | undefined,
        limit: numFlag(flags, 'limit'),
      });
      break;
    case 'logs audit':
      result = await client.auditLogs(need(rest[0], 'projectId'), {
        action: flags.action as string | undefined,
        limit: numFlag(flags, 'limit'),
      });
      break;
    case 'usage':
      result = await client.usage();
      break;
    case 'additional-usage':
      // V4.5 read-only overage view. Activation/spending-limit changes are
      // financial consent actions — Console only (Billing → Additional Usage).
      result = {
        settings: await client.overageSettings(),
        usage: await client.overageUsage(),
        invoicePreview: await client.overageInvoicePreview(),
      };
      break;
    case 'tokens list':
      result = await client.listAccessTokens();
      break;

    // ---- Messaging: SMTP provider ----
    case 'messaging smtp':
      result = await client.messagingSmtp(need(rest[0], 'projectId'));
      break;
    case 'messaging smtp-set':
      result = await client.saveMessagingSmtp(need(rest[0], 'projectId'), {
        host: need(flags.host as string | undefined, '--host'),
        port: Number(need(flags.port as string | undefined, '--port')) as 465 | 587,
        tlsMode: need(flags.tls as string | undefined, '--tls') as 'tls' | 'starttls',
        username: need(flags.username as string | undefined, '--username'),
        password: need(flags.password as string | undefined, '--password'),
        senderName: flags['sender-name'] as string | undefined,
        senderEmail: need(flags['sender-email'] as string | undefined, '--sender-email'),
        replyTo: flags['reply-to'] as string | undefined,
      });
      break;
    case 'messaging smtp-verify':
      result = await client.verifyMessagingSmtp(need(rest[0], 'projectId'));
      break;
    case 'messaging smtp-test':
      result = await client.sendMessagingTestEmail(need(rest[0], 'projectId'), flags.recipient as string | undefined);
      break;
    case 'messaging smtp-rm':
      result = await client.deleteMessagingSmtp(need(rest[0], 'projectId'));
      break;

    // ---- Messaging: branding ----
    case 'messaging branding':
      result = await client.messagingBranding(need(rest[0], 'projectId'));
      break;
    case 'messaging branding-set':
      result = await client.saveMessagingBranding(need(rest[0], 'projectId'), {
        appName: flags['app-name'] as string | undefined,
        logoUrl: flags['logo-url'] as string | undefined,
        brandColor: flags['brand-color'] as string | undefined,
        headerText: flags['header-text'] as string | undefined,
        footerText: flags['footer-text'] as string | undefined,
        websiteUrl: flags['website-url'] as string | undefined,
        supportEmail: flags['support-email'] as string | undefined,
      });
      break;
    case 'messaging branding-rm':
      result = await client.deleteMessagingBranding(need(rest[0], 'projectId'));
      break;

    // ---- Messaging: templates ----
    case 'messaging system-templates':
      result = await client.listMessagingSystemTemplates(need(rest[0], 'projectId'));
      break;
    case 'messaging templates':
      result = await client.listEmailTemplates(need(rest[0], 'projectId'));
      break;
    case 'messaging template-get':
      result = await client.getEmailTemplate(need(rest[0], 'projectId'), need(rest[1], 'template id or key'));
      break;
    case 'messaging template-create':
      result = await client.createEmailTemplate(need(rest[0], 'projectId'), {
        key: need(flags.key as string | undefined, '--key'),
        name: need(flags.name as string | undefined, '--name'),
        subject: need(flags.subject as string | undefined, '--subject'),
        text: need(flags.text as string | undefined, '--text'),
        html: flags.html as string | undefined,
      });
      break;
    case 'messaging template-update':
      result = await client.updateEmailTemplate(need(rest[0], 'projectId'), need(rest[1], 'template id or key'), {
        name: flags.name as string | undefined,
        subject: flags.subject as string | undefined,
        text: flags.text as string | undefined,
        html: flags.html as string | undefined,
      });
      break;
    case 'messaging template-rm':
      result = await client.deleteEmailTemplate(need(rest[0], 'projectId'), need(rest[1], 'template id or key'));
      break;
    case 'messaging template-duplicate':
      result = await client.duplicateEmailTemplate(
        need(rest[0], 'projectId'), need(rest[1], 'template id or key'),
        need(flags.key as string | undefined, '--key'),
      );
      break;
    case 'messaging template-preview':
      result = await client.previewEmailTemplate(
        need(rest[0], 'projectId'), need(rest[1], 'template id or key'),
        flags.variables ? (jsonFlag(flags, 'variables') as Record<string, string | number | boolean>) : undefined,
      );
      break;
    case 'messaging template-test':
      result = await client.testEmailTemplate(need(rest[0], 'projectId'), need(rest[1], 'template id or key'), {
        recipient: flags.recipient as string | undefined,
        variables: flags.variables ? (jsonFlag(flags, 'variables') as Record<string, string | number | boolean>) : undefined,
      });
      break;

    // ---- Messaging: data plane (project SECRET key) ----
    case 'messaging send':
    case 'messaging messages':
    case 'messaging message': {
      const project = await client.getProject(need(rest[0], 'projectId'));
      const data = messagingDataClient(project.apiHostname);
      if (sub === 'send') {
        const template = flags.template as string | undefined;
        result = await data.sendEmail({
          to: addressList(need(flags.to as string | undefined, '--to')),
          cc: flags.cc ? addressList(flags.cc as string) : undefined,
          bcc: flags.bcc ? addressList(flags.bcc as string) : undefined,
          ...(template
            ? { template }
            : {
                subject: need(flags.subject as string | undefined, '--subject'),
                text: need(flags.text as string | undefined, '--text'),
              }),
          variables: flags.variables ? (jsonFlag(flags, 'variables') as Record<string, string | number | boolean>) : undefined,
          attachments: parseAttachFlags(multi.attach),
          idempotencyKey: flags['idempotency-key'] as string | undefined,
        });
      } else if (sub === 'messages') {
        result = await data.listMessages({
          status: flags.status as 'queued' | 'processing' | 'accepted' | 'failed' | 'unknown' | 'cancelled' | undefined,
          limit: numFlag(flags, 'limit'),
        });
      } else {
        result = await data.getMessage(need(rest[1], 'messageId'));
      }
      break;
    }

    // ---- Notifications ----
    case 'notifications list':
      result = await client.listNotifications({
        category: flags.category as string | undefined,
        unread: boolFlag(flags, 'unread'),
        limit: numFlag(flags, 'limit'),
      });
      break;
    case 'notifications unread':
      result = await client.notificationsUnreadCount();
      break;
    case 'notifications read':
      result = await client.markNotificationRead(need(rest[0], 'notificationId'));
      break;
    case 'notifications read-all':
      result = await client.markAllNotificationsRead();
      break;
    case 'notifications preferences':
      result = await client.notificationPreferences();
      break;
    case 'notifications preference':
      result = await client.updateNotificationPreference(need(rest[0], 'category'), {
        ...(flags.email !== undefined ? { emailEnabled: boolFlag(flags, 'email') } : {}),
        ...(flags.inapp !== undefined ? { inappEnabled: boolFlag(flags, 'inapp') } : {}),
      });
      break;
    default:
      throw new Error(`Unknown command "${positional.join(' ')}". Run "cubibase --help".`);
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

main().catch((err: unknown) => {
  if (err instanceof ImportNotDone) {
    process.stdout.write(`${JSON.stringify(err.report, null, 2)}\n`);
  }
  const payload = err instanceof CubiBaseError
    ? { error: err.toJSON() }
    : { error: { code: err instanceof ImportNotDone ? 'import_not_done' : 'cli_error', message: err instanceof Error ? err.message : String(err) } };
  process.stderr.write(`${JSON.stringify(payload)}\n`);
  process.exit(1);
});
