import { createHash } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ControlClient, DataClient, CubiBaseError, analyzeCsv, planCsvImport } from '@cubibasehq/client';
import { searchDocs } from './docs-search.js';

export type FeatureGroup = 'projects' | 'database' | 'storage' | 'functions' | 'messaging' | 'data' | 'observability' | 'docs';
export const FEATURE_GROUPS: FeatureGroup[] = ['projects', 'database', 'storage', 'functions', 'messaging', 'data', 'observability', 'docs'];

export interface CubiBaseMcpOptions {
  /** Personal access token (cb_pat_...). Required. */
  token: string;
  /** Control plane base URL. Default https://api.cubibase.com */
  baseUrl?: string;
  /**
   * Optional project secret key (cb_sec_...) for Data API tools. When set,
   * data tools act as the service actor (RLS applies with
   * cubibase.role='service'); without it, data tools are disabled.
   */
  serviceKey?: string;
  /**
   * Read-only mode: mutating tools are not registered at all. Prefer this
   * for untrusted or exploratory agent sessions (env CUBIBASE_READ_ONLY=1).
   */
  readOnly?: boolean;
  /**
   * Restrict registered tools to these feature groups (env
   * CUBIBASE_FEATURES=database,storage). Default: all groups.
   */
  features?: FeatureGroup[];
  /** Test seam: custom fetch for the underlying clients. */
  fetchImpl?: typeof fetch;
}

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

function ok(data: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function fail(err: unknown): ToolResult {
  if (err instanceof CubiBaseError) {
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify(err.toJSON(), null, 2) }],
    };
  }
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ code: 'client_error', message: err instanceof Error ? err.message : String(err) }) }],
  };
}

/**
 * Builds the CubiBase MCP server. Tools map 1:1 to Control API operations;
 * every error is returned as structured JSON with the engine's stable error
 * code so agents can recover (401 -> re-auth, 429 -> wait retryAfterSeconds).
 *
 * Safety knobs: readOnly removes every mutating tool from the tool list;
 * features limits the surface to selected groups (projects, database,
 * storage, functions, messaging, data, observability, docs).
 */
export function createCubiBaseMcpServer(options: CubiBaseMcpOptions): McpServer {
  const control = new ControlClient({ baseUrl: options.baseUrl, token: options.token, fetchImpl: options.fetchImpl });
  const server = new McpServer({ name: 'cubibase', version: '0.2.13' });
  const enabled = new Set<FeatureGroup>(options.features?.length ? options.features : FEATURE_GROUPS);
  const readOnly = options.readOnly === true;

  const projectId = z.string().describe('Project UUID (from cubibase_list_projects)');
  const table = z.string().describe('Table name');
  const schema = z.string().optional().describe('public (default) or one of your own schemas');

  /** Register a tool only when its feature group is enabled (and, for writes, readOnly is off). */
  function tool(
    name: string,
    group: FeatureGroup,
    kind: 'read' | 'write',
    config: { description: string; inputSchema: Record<string, z.ZodTypeAny> },
    handler: (args: Record<string, unknown>) => Promise<ToolResult>,
  ): void {
    if (!enabled.has(group)) return;
    if (kind === 'write' && readOnly) return;
    server.registerTool(name, config as never, (async (args: Record<string, unknown>) => {
      try { return await handler(args); } catch (err) { return fail(err); }
    }) as never);
  }

  async function dataClientFor(id: string): Promise<DataClient> {
    if (!options.serviceKey) {
      throw new CubiBaseError(400, 'service_key_required', 'Data API tools need CUBIBASE_SERVICE_KEY (cb_sec_...) configured. Create one in the console under API keys, or use cubibase_list_rows / cubibase_run_sql for console-grade access.');
    }
    const project = await control.getProject(id);
    const scheme = (options.baseUrl ?? 'https://api.cubibase.com').startsWith('http://') ? 'http' : 'https';
    return new DataClient({
      baseUrl: `${scheme}://${project.apiHostname}`,
      token: options.serviceKey,
      fetchImpl: options.fetchImpl,
    });
  }

  // ---- Projects -----------------------------------------------------------

  tool('cubibase_list_projects', 'projects', 'read', {
    description: 'List all CubiBase projects the token can access, with id, slug, status, and API hostname.',
    inputSchema: {},
  }, async () => ok(await control.listProjects()));

  tool('cubibase_get_project', 'projects', 'read', {
    description: 'Get one project by id, including provisioning status.',
    inputSchema: { projectId },
  }, async ({ projectId: id }) => ok(await control.getProject(id as string)));

  tool('cubibase_create_project', 'projects', 'write', {
    description: 'Create a new project (provisions an isolated PostgreSQL database). Poll cubibase_get_project until status is active. Requires a verified account and write scope.',
    inputSchema: {
      name: z.string().describe('Display name'),
      slug: z.string().optional().describe('URL slug; derived from name when omitted'),
    },
  }, async (input) => ok(await control.createProject(input as { name: string; slug?: string })));

  tool('cubibase_update_project', 'projects', 'write', {
    description: 'Rename a project (name) or change its display region label.',
    inputSchema: {
      projectId,
      name: z.string().optional().describe('New display name'),
      region: z.string().optional().describe('Region label'),
    },
  }, async ({ projectId: id, ...input }) => ok(await control.updateProject(id as string, input)));

  tool('cubibase_delete_project', 'projects', 'write', {
    description: 'PERMANENTLY delete a project and its database. Requires typing the slug in confirmSlug as an explicit safeguard. Irreversible.',
    inputSchema: {
      projectId,
      confirmSlug: z.string().describe('Must equal the project slug; the engine requires "delete {slug}"'),
    },
  }, async ({ projectId: id, confirmSlug }) => {
    await control.deleteProject(id as string, confirmSlug as string);
    return ok({ deleted: true, projectId: id });
  });

  // ---- Schema: tables & columns ---------------------------------------------

  tool('cubibase_list_tables', 'database', 'read', {
    description: 'List tables and columns of a project schema (default public).',
    inputSchema: { projectId, schema: z.string().optional().describe('public (default), one of your own schemas, auth, vault, logs') },
  }, async ({ projectId: id, schema }) => ok(await control.listTables(id as string, (schema as string) ?? 'public')));

  tool('cubibase_create_schema', 'database', 'write', {
    description: 'Create a schema for tables the Data API must not serve. The Console, SQL and functions can use them.',
    inputSchema: { projectId, name: z.string().describe('snake_case; platform names such as auth are reserved') },
  }, async ({ projectId: id, name }) => ok(await control.createSchema(id as string, { name: name as string })));

  const columnInput = z.object({
    name: z.string(),
    type: z.enum([
      'uuid', 'text', 'varchar', 'char', 'smallint', 'integer', 'bigint', 'numeric', 'real', 'double', 'boolean',
      'date', 'time', 'timestamp', 'timestamptz', 'interval', 'json', 'jsonb', 'bytea', 'inet', 'enum',
    ]),
    length: z.number().int().optional().describe('varchar and char'),
    precision: z.number().int().optional().describe('numeric digits, or fractional seconds of a time type'),
    scale: z.number().int().optional().describe('numeric'),
    enum: z.object({ schema: z.string().optional(), name: z.string() }).optional().describe('Existing enum type, when type is enum'),
    array: z.boolean().optional(),
    primaryKey: z.boolean().optional(),
    nullable: z.boolean().optional().describe('Default false'),
    identity: z.boolean().optional().describe('Auto-incrementing smallint, integer or bigint'),
    default: z.union([
      z.enum(['gen_random_uuid()', 'now()', 'true', 'false']),
      z.object({ value: z.union([z.string(), z.number(), z.boolean()]) }),
    ]).optional().describe('A function or boolean by name, or any literal as {"value": 0}'),
  });
  const columnNames = z.array(z.string()).min(1);
  const keyAction = z.enum(['no_action', 'restrict', 'cascade', 'set_null', 'set_default']).optional();

  tool('cubibase_create_table', 'database', 'write', {
    description: 'Create a table, with its keys and indexes. Not exposed to the Data API until cubibase_set_exposure grants operations. rlsUserColumn enables per-user row security. The Data API serves the public schema only: use another schema for tables that only SQL and functions read.',
    inputSchema: {
      projectId,
      schema,
      name: table,
      columns: z.array(columnInput),
      primaryKey: columnNames.optional().describe('Composite primary key. For one column, set primaryKey on the column instead'),
      unique: z.array(z.object({ name: z.string().optional(), columns: columnNames })).optional(),
      foreignKeys: z.array(z.object({
        name: z.string().optional(),
        columns: columnNames,
        references: z.object({ schema: z.string().optional(), table: z.string(), columns: columnNames }),
        onDelete: keyAction,
        onUpdate: keyAction,
      })).optional(),
      indexes: z.array(z.object({
        name: z.string(),
        method: z.string().optional().describe('btree (default), gin, gist, hash, ...'),
        unique: z.boolean().optional(),
        columns: z.array(z.object({ column: z.string(), order: z.enum(['ASC', 'DESC']).optional(), nulls: z.enum(['FIRST', 'LAST']).optional() })).min(1),
      })).optional(),
      rlsUserColumn: z.string().optional().describe('Column holding the end-user id for RLS, e.g. user_id'),
    },
  }, async ({ projectId: id, ...input }) => ok(await control.createTable(id as string, input as never)));

  tool('cubibase_add_column', 'database', 'write', {
    description: 'Add a column to an existing table.',
    inputSchema: { projectId, schema, table, column: columnInput },
  }, async ({ projectId: id, table: name, column, schema: inSchema }) =>
    ok(await control.addColumn(id as string, name as string, column as never, inSchema as string | undefined)));

  tool('cubibase_drop_column', 'database', 'write', {
    description: 'Drop a column from a table. Data in the column is lost.',
    inputSchema: { projectId, schema, table, column: z.string() },
  }, async ({ projectId: id, table: name, column, schema: inSchema }) => {
    await control.dropColumn(id as string, name as string, column as string, inSchema as string | undefined);
    return ok({ dropped: true, table: name, column });
  });

  tool('cubibase_set_exposure', 'database', 'write', {
    description: 'Grant or revoke Data API operations (select/insert/update/delete) on a table. RLS still applies to every request.',
    inputSchema: {
      projectId,
      table,
      select: z.boolean(),
      insert: z.boolean(),
      update: z.boolean(),
      delete: z.boolean(),
    },
  }, async ({ projectId: id, table: name, ...exposure }) => ok(await control.setExposure(id as string, name as string, exposure as never)));

  // ---- Schema: policies -------------------------------------------------------

  tool('cubibase_list_policies', 'database', 'read', {
    description: 'List RLS policies on public tables.',
    inputSchema: { projectId },
  }, async ({ projectId: id }) => ok(await control.listPolicies(id as string)));

  tool('cubibase_create_policy', 'database', 'write', {
    description: "Create an RLS policy. Example user policy: using \"user_id = cubibase.current_user_id()\". Service-key access: using \"cubibase.current_role() = 'service'\".",
    inputSchema: {
      projectId,
      table,
      name: z.string().describe('Policy name (snake_case)'),
      command: z.enum(['ALL', 'SELECT', 'INSERT', 'UPDATE', 'DELETE']).optional(),
      roles: z.array(z.enum(['api', 'sql', 'owner'])).optional().describe('Default [api]. api = Data API, sql = Console, owner = the table owner that SECURITY DEFINER functions (e.g. trigger functions on auth.users) run as'),
      using: z.string().optional().describe('USING expression'),
      withCheck: z.string().optional().describe('WITH CHECK expression'),
    },
  }, async ({ projectId: id, ...input }) => ok(await control.createPolicy(id as string, input as never)));

  tool('cubibase_drop_policy', 'database', 'write', {
    description: 'Drop an RLS policy from a table.',
    inputSchema: { projectId, table, name: z.string() },
  }, async ({ projectId: id, table: name, name: policy }) => {
    await control.dropPolicy(id as string, name as string, policy as string);
    return ok({ dropped: true, table: name, policy });
  });

  // ---- Schema: database triggers ----------------------------------------------

  tool('cubibase_list_db_triggers', 'database', 'read', {
    description: 'List PostgreSQL triggers on public, custom-schema and auth tables, each with its schema (not serverless Function triggers).',
    inputSchema: { projectId },
  }, async ({ projectId: id }) => ok(await control.listDbTriggers(id as string)));

  tool('cubibase_create_db_trigger', 'database', 'write', {
    description: 'Create a PostgreSQL trigger calling an existing SQL/plpgsql function. TRUNCATE requires level STATEMENT; constraint triggers must be AFTER ROW.',
    inputSchema: {
      projectId,
      schema: z.string().optional().describe('Table schema: public (default), one of your schemas, or auth. On auth tables (e.g. auth.users) the trigger must be AFTER and the function SECURITY DEFINER; the target table then needs an INSERT/UPDATE policy for the owner role'),
      table,
      name: z.string(),
      events: z.array(z.enum(['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'])).min(1),
      function: z.string().describe('Existing trigger function name (returns trigger)'),
      timing: z.enum(['BEFORE', 'AFTER', 'INSTEAD OF']).optional(),
      level: z.enum(['ROW', 'STATEMENT']).optional(),
      updateColumns: z.array(z.string()).optional().describe('UPDATE OF columns; requires UPDATE event'),
      when: z.string().optional().describe('WHEN condition'),
    },
  }, async ({ projectId: id, ...input }) => ok(await control.createDbTrigger(id as string, input as never)));

  tool('cubibase_set_db_trigger_enabled', 'database', 'write', {
    description: 'Enable or disable a PostgreSQL trigger without dropping it.',
    inputSchema: { projectId, table, name: z.string(), enabled: z.boolean(), schema: z.string().optional().describe('Table schema (default public; auth for triggers on auth tables)') },
  }, async ({ projectId: id, table: name, name: trigger, enabled, schema }) =>
    ok(await control.setDbTriggerEnabled(id as string, name as string, trigger as string, enabled as boolean, schema as string | undefined)));

  tool('cubibase_drop_db_trigger', 'database', 'write', {
    description: 'Drop a PostgreSQL trigger.',
    inputSchema: { projectId, table, name: z.string(), schema: z.string().optional().describe('Table schema (default public; auth for triggers on auth tables)') },
  }, async ({ projectId: id, table: name, name: trigger, schema }) => {
    await control.dropDbTrigger(id as string, name as string, trigger as string, schema as string | undefined);
    return ok({ dropped: true, schema: schema ?? 'public', table: name, trigger });
  });

  // ---- Schema: indexes -----------------------------------------------------------

  tool('cubibase_list_indexes', 'database', 'read', {
    description: 'List indexes on the tables of a schema (default public).',
    inputSchema: { projectId, schema },
  }, async ({ projectId: id, schema: inSchema }) => ok(await control.listIndexes(id as string, inSchema as string | undefined)));

  tool('cubibase_create_index', 'database', 'write', {
    description: 'Create an index. Provide columns OR an expression (not both). Only btree indexes can be unique.',
    inputSchema: {
      projectId,
      schema,
      table,
      name: z.string(),
      columns: z.array(z.object({
        column: z.string(),
        order: z.enum(['ASC', 'DESC']).optional(),
        nulls: z.enum(['FIRST', 'LAST']).optional(),
      })).optional(),
      method: z.string().optional().describe('btree (default), gin, gist, hash, ...'),
      unique: z.boolean().optional(),
      expression: z.string().optional().describe('Expression index, e.g. lower(email)'),
      where: z.string().optional().describe('Partial index predicate'),
    },
  }, async ({ projectId: id, ...input }) => ok(await control.createIndex(id as string, input as never)));

  tool('cubibase_drop_index', 'database', 'write', {
    description: 'Drop an index by name.',
    inputSchema: { projectId, schema, name: z.string() },
  }, async ({ projectId: id, name, schema: inSchema }) => {
    await control.dropIndex(id as string, name as string, inSchema as string | undefined);
    return ok({ dropped: true, index: name });
  });

  // ---- Schema: types ---------------------------------------------------------------

  tool('cubibase_list_types', 'database', 'read', {
    description: 'List custom types (enums and composites) of a schema (default public).',
    inputSchema: { projectId, schema },
  }, async ({ projectId: id, schema: inSchema }) => ok(await control.listTypes(id as string, inSchema as string | undefined)));

  tool('cubibase_create_enum_type', 'database', 'write', {
    description: 'Create an enum type, e.g. order_status with labels pending, paid, shipped.',
    inputSchema: { projectId, schema, name: z.string(), labels: z.array(z.string()).min(1) },
  }, async ({ projectId: id, ...input }) => ok(await control.createEnumType(id as string, input as never)));

  tool('cubibase_create_composite_type', 'database', 'write', {
    description: 'Create a composite type with named attributes.',
    inputSchema: {
      projectId,
      schema,
      name: z.string(),
      attributes: z.array(z.object({ name: z.string(), type: z.string() })).min(1),
    },
  }, async ({ projectId: id, ...input }) => ok(await control.createCompositeType(id as string, input as never)));

  tool('cubibase_add_enum_label', 'database', 'write', {
    description: 'Add a label to an enum type, optionally positioned before/after an existing label.',
    inputSchema: {
      projectId,
      schema,
      name: z.string().describe('Enum type name'),
      label: z.string(),
      before: z.string().optional(),
      after: z.string().optional(),
    },
  }, async ({ projectId: id, name, schema: inSchema, ...input }) =>
    ok(await control.addTypeLabel(id as string, name as string, input as never, inSchema as string | undefined)));

  tool('cubibase_drop_type', 'database', 'write', {
    description: 'Drop a custom type. Fails if columns still use it.',
    inputSchema: { projectId, schema, name: z.string() },
  }, async ({ projectId: id, name, schema: inSchema }) => {
    await control.dropType(id as string, name as string, inSchema as string | undefined);
    return ok({ dropped: true, type: name });
  });

  // ---- Schema: views ---------------------------------------------------------------

  tool('cubibase_list_views', 'database', 'read', {
    description: 'List views and materialized views in the public schema.',
    inputSchema: { projectId },
  }, async ({ projectId: id }) => ok(await control.listViews(id as string)));

  tool('cubibase_create_view', 'database', 'write', {
    description: 'Create a view (or materialized view) from a SELECT query. apiSelect=true exposes it to Data API reads; RLS of underlying tables still applies.',
    inputSchema: {
      projectId,
      name: z.string(),
      query: z.string().describe('SELECT statement defining the view'),
      materialized: z.boolean().optional(),
      replace: z.boolean().optional().describe('CREATE OR REPLACE'),
      apiSelect: z.boolean().optional(),
    },
  }, async ({ projectId: id, ...input }) => ok(await control.createView(id as string, input as never)));

  tool('cubibase_refresh_view', 'database', 'write', {
    description: 'Refresh a materialized view.',
    inputSchema: { projectId, name: z.string() },
  }, async ({ projectId: id, name }) => ok(await control.refreshView(id as string, name as string)));

  tool('cubibase_drop_view', 'database', 'write', {
    description: 'Drop a view or materialized view.',
    inputSchema: { projectId, name: z.string() },
  }, async ({ projectId: id, name }) => {
    await control.dropView(id as string, name as string);
    return ok({ dropped: true, view: name });
  });

  // ---- Rows & SQL (console-grade) ---------------------------------------------

  tool('cubibase_list_rows', 'database', 'read', {
    description: 'List rows as the project sql role (console-grade; bypasses Data API exposure but not platform-schema redaction). Filters: column=op.value (eq, neq, gt, gte, lt, lte, like, ilike, is, in, cs, cd, ov, match, imatch, fts, plfts, phfts, wfts; not. prefix; in lists col=in.(a,b)); boolean trees via filters { "or": "(col.eq.a,col.eq.b)" }.',
    inputSchema: {
      projectId,
      table,
      limit: z.number().int().min(1).max(1000).optional(),
      offset: z.number().int().min(0).optional(),
      order: z.string().optional().describe('column.asc or column.desc'),
      filters: z.record(z.string(), z.string()).optional().describe('e.g. { "status": "eq.active" }, { "status": "in.(active,trialing)" }, { "or": "(status.eq.active,status.eq.trialing)" }'),
    },
  }, async ({ projectId: id, table: name, limit, offset, order, filters }) =>
    ok(await control.listRows(id as string, name as string, {
      limit: limit as number | undefined,
      offset: offset as number | undefined,
      order: order as string | undefined,
      ...(filters as Record<string, string> | undefined),
    })));

  tool('cubibase_insert_row', 'database', 'write', {
    description: 'Insert a row into a public table as the sql role (console-grade).',
    inputSchema: { projectId, table, values: z.record(z.string(), z.unknown()) },
  }, async ({ projectId: id, table: name, values }) => ok(await control.insertRow(id as string, name as string, values as Record<string, unknown>)));

  tool('cubibase_update_row', 'database', 'write', {
    description: 'Update one row by primary key as the sql role (console-grade).',
    inputSchema: { projectId, table, id: z.string().describe('Primary key value'), values: z.record(z.string(), z.unknown()) },
  }, async ({ projectId: id, table: name, id: rowId, values }) =>
    ok(await control.updateRow(id as string, name as string, rowId as string, values as Record<string, unknown>)));

  tool('cubibase_delete_row', 'database', 'write', {
    description: 'Delete one row by primary key as the sql role (console-grade).',
    inputSchema: { projectId, table, id: z.string().describe('Primary key value') },
  }, async ({ projectId: id, table: name, id: rowId }) => ok(await control.deleteRow(id as string, name as string, rowId as string)));

  tool('cubibase_run_sql', 'database', 'read', {
    description: 'Run ONE read-only SQL statement (SELECT/EXPLAIN/SHOW/WITH...SELECT) as the project sql role. Writes are rejected by the engine; use row and schema tools instead.',
    inputSchema: { projectId, sql: z.string() },
  }, async ({ projectId: id, sql }) => ok(await control.runSql(id as string, sql as string)));

  tool('cubibase_create_sql_function', 'database', 'write', {
    description: 'Create or replace a SQL/plpgsql function. apiExecute=true makes it callable over the Data API at POST /rest/v1/rpc/{name}.',
    inputSchema: {
      projectId,
      name: z.string(),
      arguments: z.array(z.object({ name: z.string(), type: z.string(), default: z.string().optional() })).optional(),
      returnType: z.string(),
      returnsSetof: z.boolean().optional(),
      language: z.enum(['sql', 'plpgsql']).optional(),
      volatility: z.enum(['IMMUTABLE', 'STABLE', 'VOLATILE']).optional(),
      security: z.enum(['INVOKER', 'DEFINER']).optional().describe('Default INVOKER. DEFINER runs as the owner; required for trigger functions on auth tables'),
      replace: z.boolean().optional().describe('CREATE OR REPLACE an existing function'),
      body: z.string(),
      apiExecute: z.boolean().optional(),
    },
  }, async ({ projectId: id, ...input }) => ok(await control.createSqlFunction(id as string, input as never)));

  tool('cubibase_drop_sql_function', 'database', 'write', {
    description: 'Drop a SQL function. For overloaded functions pass args as a comma-separated type list, e.g. "integer, text".',
    inputSchema: { projectId, name: z.string(), args: z.string().optional() },
  }, async ({ projectId: id, name, args }) => {
    await control.dropSqlFunction(id as string, name as string, args as string | undefined);
    return ok({ dropped: true, function: name });
  });

  // ---- Imports ---------------------------------------------------------------

  const importId = z.string().describe('Import UUID (from cubibase_list_imports)');

  tool('cubibase_list_imports', 'database', 'read', {
    description: 'List the CSV and database imports of a project, newest first. enabled is false when the server has imports turned off. To import a whole PostgreSQL database, ask the user to run the CLI on a computer that reaches it: `npx -y @cubibasehq/cli import check <projectId>`, then `import run`, with SOURCE_DATABASE_URL set. Never ask for that URL in chat.',
    inputSchema: { projectId },
  }, async ({ projectId: id }) => ok(await control.listImports(id as string)));

  tool('cubibase_get_import', 'database', 'read', {
    description: 'Get the status, progress, row counts or error of one import. An error names the table, line and column when they are known.',
    inputSchema: { projectId, importId },
  }, async ({ projectId: id, importId: run }) => ok(await control.getImport(id as string, run as string)));

  tool('cubibase_import_csv', 'database', 'write', {
    description: 'Import CSV text into a new table (create) or an existing one (table). All rows or none. For a new table, column types are detected and an id key is added when the file has none. Set check to true first to see the detected columns and any problem without changing anything. For files over about 1 MB use the CLI: `npx -y @cubibasehq/cli import csv <projectId> --file data.csv`.',
    inputSchema: {
      projectId,
      schema: z.string().optional().describe('public (default), or one of your own schemas. A new table creates a missing schema'),
      table: z.string().optional().describe('Existing table to add the rows to'),
      create: z.string().optional().describe('Name of the table to create'),
      content: z.string().min(1).describe('The CSV text, header line first'),
      delimiter: z.enum([',', ';', '\t', '|']).optional().describe('Detected when omitted'),
      map: z.record(z.string(), z.string()).optional().describe('Header to column name, for headers that do not match'),
      skip: z.array(z.string()).optional().describe('Headers to leave out'),
      columns: z.array(columnInput).optional().describe('Replaces the detected columns of a new table'),
      check: z.boolean().optional().describe('Only report what the import would do'),
    },
  }, async ({ projectId: id, content, delimiter, check: checkOnly, ...plan }) => {
    const bytes = Buffer.from(content as string, 'utf8');
    const analysis = analyzeCsv(content as string, { delimiter: delimiter as string | undefined });
    const file = { sizeBytes: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') };
    const input = await planCsvImport(control, id as string, analysis, file, plan as never);
    const { ok: valid, problems } = await control.checkImport(id as string, input);
    const report = { rows: analysis.rowCount, columns: input.columns, ...(input.create ? { create: input.create } : { table: input.target }) };
    if (checkOnly || !valid) return { ...ok({ ok: valid, problems, ...report }), ...(valid || checkOnly ? {} : { isError: true }) };
    const status = await control.runImport(id as string, input, [new Blob([bytes])], { pollMs: 1_000 });
    return { ...ok({ import: status, ...report }), ...(status.status === 'succeeded' ? {} : { isError: true }) };
  });

  tool('cubibase_cancel_import', 'database', 'write', {
    description: 'Cancel an import that has not finished. Nothing it loaded is kept.',
    inputSchema: { projectId, importId },
  }, async ({ projectId: id, importId: run }) => ok(await control.cancelImport(id as string, run as string)));

  // ---- Storage ---------------------------------------------------------------

  tool('cubibase_storage_usage', 'storage', 'read', {
    description: 'Project storage consumption vs plan quota (bytes stored, object count).',
    inputSchema: { projectId },
  }, async ({ projectId: id }) => ok(await control.storageUsage(id as string)));

  tool('cubibase_list_buckets', 'storage', 'read', {
    description: 'List storage buckets with visibility, size limits, and allowed MIME types.',
    inputSchema: { projectId },
  }, async ({ projectId: id }) => ok(await control.listBuckets(id as string)));

  tool('cubibase_create_bucket', 'storage', 'write', {
    description: 'Create a storage bucket. public=true serves objects at /storage/v1/public/{bucket}/{path} without auth. In a private bucket each end user reaches only their own files: the ones they uploaded, and everything under {user_id}/.',
    inputSchema: {
      projectId,
      name: z.string().describe('Bucket name (lowercase, dashes)'),
      public: z.boolean().optional().describe('Default false (private: end users reach only their own files; signed URLs share one file)'),
      fileSizeLimitBytes: z.number().int().positive().nullable().optional(),
      allowedMimeTypes: z.array(z.string()).nullable().optional().describe('null = any type'),
    },
  }, async ({ projectId: id, ...input }) => ok(await control.createBucket(id as string, input as never)));

  tool('cubibase_update_bucket', 'storage', 'write', {
    description: 'Change bucket visibility, per-file size limit, or allowed MIME types.',
    inputSchema: {
      projectId,
      bucket: z.string(),
      public: z.boolean().optional(),
      fileSizeLimitBytes: z.number().int().positive().nullable().optional(),
      allowedMimeTypes: z.array(z.string()).nullable().optional(),
    },
  }, async ({ projectId: id, bucket, ...input }) => ok(await control.updateBucket(id as string, bucket as string, input as never)));

  tool('cubibase_delete_bucket', 'storage', 'write', {
    description: 'Delete a bucket. The engine refuses unless it is empty (or confirms cascade per its rules).',
    inputSchema: { projectId, bucket: z.string() },
  }, async ({ projectId: id, bucket }) => ok(await control.deleteBucket(id as string, bucket as string)));

  tool('cubibase_list_objects', 'storage', 'read', {
    description: 'List objects in a bucket, across all end users. Use prefix for folders and search for substring matching.',
    inputSchema: {
      projectId,
      bucket: z.string(),
      prefix: z.string().optional(),
      limit: z.number().int().min(1).max(1000).optional(),
      offset: z.number().int().min(0).optional(),
      search: z.string().optional(),
    },
  }, async ({ projectId: id, ...query }) => ok(await control.listObjects(id as string, query as never)));

  tool('cubibase_upload_file', 'storage', 'write', {
    description: 'Upload a file end-to-end (reserve → presigned S3 POST → complete). Content is text (utf8) or base64. Best for small files (configs, JSON, images up to a few MB); larger files should use cubibase_create_upload_url and upload out-of-band. The file has no end-user owner: in a private bucket, a user sees it only when the path starts with their user id ({user_id}/…).',
    inputSchema: {
      projectId,
      bucket: z.string(),
      path: z.string().describe('Logical object path. Start it with a user id to give that user access, e.g. {user_id}/invoice.pdf'),
      content: z.string().describe('File content: plain text, or base64 when contentEncoding=base64'),
      contentEncoding: z.enum(['utf8', 'base64']).optional().describe('Default utf8'),
      mimeType: z.string().optional().describe('Default application/octet-stream'),
      fileName: z.string().optional(),
      overwrite: z.boolean().optional().describe('Required to replace an existing object'),
    },
  }, async ({ projectId: id, bucket, path, content, contentEncoding, mimeType, fileName, overwrite }) => {
    const bytes = contentEncoding === 'base64'
      ? new Uint8Array(Buffer.from(content as string, 'base64'))
      : (content as string);
    return ok(await control.uploadFile(id as string, {
      bucket: bucket as string,
      path: path as string,
      content: bytes,
      mimeType: mimeType as string | undefined,
      fileName: fileName as string | undefined,
      overwrite: overwrite as boolean | undefined,
    }));
  });

  tool('cubibase_create_upload_url', 'storage', 'write', {
    description: 'Reserve an upload and return a presigned S3 POST (url + fields) for out-of-band upload of large files. After the POST succeeds, call cubibase_complete_upload with the uploadId. Start the path with {user_id}/ to give that end user access to the file.',
    inputSchema: {
      projectId,
      bucket: z.string(),
      path: z.string(),
      sizeBytes: z.number().int().positive().describe('Exact byte length; S3 rejects any other size'),
      mimeType: z.string().optional(),
      overwrite: z.boolean().optional(),
    },
  }, async ({ projectId: id, ...input }) => ok(await control.createUpload(id as string, input as never)));

  tool('cubibase_complete_upload', 'storage', 'write', {
    description: 'Finalize a reserved upload after the presigned POST succeeded. Verifies size/type against S3 and makes the object ready.',
    inputSchema: { projectId, uploadId: z.string() },
  }, async ({ projectId: id, uploadId }) => ok(await control.completeUpload(id as string, uploadId as string)));

  tool('cubibase_delete_object', 'storage', 'write', {
    description: 'Delete a stored object by id (from cubibase_list_objects).',
    inputSchema: { projectId, objectId: z.string() },
  }, async ({ projectId: id, objectId }) => ok(await control.deleteObject(id as string, objectId as string)));

  tool('cubibase_move_object', 'storage', 'write', {
    description: 'Move or rename a stored object inside its bucket, by id (from cubibase_list_objects). Nothing is copied and the id stays. A path that starts with an end user\'s id (<userId>/file) makes that user the owner, and the previous owner loses access; elsewhere the owner stays. Fails with storage_object_exists when the path is taken.',
    inputSchema: {
      projectId,
      objectId: z.string(),
      path: z.string().min(1).max(1024).describe('New full path in the same bucket, e.g. <userId>/invoice.pdf'),
    },
  }, async ({ projectId: id, objectId, path }) =>
    ok(await control.moveObject(id as string, objectId as string, path as string)));

  tool('cubibase_sign_object_url', 'storage', 'read', {
    description: 'Get a shareable download URL: public URL for public buckets, expiring signed URL (30–3600 s) for private ones.',
    inputSchema: {
      projectId,
      objectId: z.string(),
      expiresIn: z.number().int().min(30).max(3600).optional(),
    },
  }, async ({ projectId: id, objectId, expiresIn }) =>
    ok(await control.signObjectUrl(id as string, objectId as string, expiresIn as number | undefined)));

  // ---- Functions (serverless) --------------------------------------------------

  tool('cubibase_function_templates', 'functions', 'read', {
    description: 'List starter templates for new functions (id, name, description, source).',
    inputSchema: {},
  }, async () => ok(await control.functionTemplates()));

  tool('cubibase_functions_usage', 'functions', 'read', {
    description: 'Function invocations and compute consumption vs plan quotas.',
    inputSchema: { projectId },
  }, async ({ projectId: id }) => ok(await control.functionsUsage(id as string)));

  tool('cubibase_list_functions', 'functions', 'read', {
    description: 'List serverless functions with status, triggers, and active deployment.',
    inputSchema: { projectId },
  }, async ({ projectId: id }) => ok(await control.listFunctions(id as string)));

  tool('cubibase_get_function', 'functions', 'read', {
    description: 'Get one function by id or name: source code, top-level deploymentStatus (ready|not_deployed), latestDeployment (newest attempt incl. failures), triggers, deployments history, and secrets (names only).',
    inputSchema: { projectId, function: z.string().describe('Function id or name') },
  }, async ({ projectId: id, function: fn }) => ok(await control.getFunction(id as string, fn as string)));

  tool('cubibase_create_function', 'functions', 'write', {
    description: 'Create a TypeScript/JavaScript function. Provide sourceCode or templateId. After creation call cubibase_deploy_function to build and activate it. httpAuthMode: public, jwt (default), api_key, internal.',
    inputSchema: {
      projectId,
      name: z.string().describe('lowercase letters, digits, dashes (2-40 chars)'),
      description: z.string().optional(),
      language: z.enum(['typescript', 'javascript']).optional(),
      sourceCode: z.string().optional().describe('Function source; export default async (req, ctx) => Response'),
      templateId: z.string().optional().describe('From cubibase_function_templates'),
      httpAuthMode: z.enum(['public', 'jwt', 'api_key', 'internal']).optional(),
      timeoutSeconds: z.number().int().min(1).max(60).optional(),
      memoryMb: z.number().int().min(128).max(3008).optional(),
      createHttpTrigger: z.boolean().optional().describe('Default true'),
    },
  }, async ({ projectId: id, ...input }) => ok(await control.createFunction(id as string, input as never)));

  tool('cubibase_update_function', 'functions', 'write', {
    description: 'Update function source/config. Source changes need cubibase_deploy_function to take effect. enabled=false pauses all triggers.',
    inputSchema: {
      projectId,
      function: z.string(),
      description: z.string().optional(),
      language: z.enum(['typescript', 'javascript']).optional(),
      sourceCode: z.string().optional(),
      enabled: z.boolean().optional(),
      httpAuthMode: z.enum(['public', 'jwt', 'api_key', 'internal']).optional(),
      timeoutSeconds: z.number().int().min(1).max(60).optional(),
      memoryMb: z.number().int().min(128).max(3008).optional(),
    },
  }, async ({ projectId: id, function: fn, ...input }) => ok(await control.updateFunction(id as string, fn as string, input as never)));

  tool('cubibase_delete_function', 'functions', 'write', {
    description: 'Delete a function with its deployments, triggers, and secrets.',
    inputSchema: { projectId, function: z.string() },
  }, async ({ projectId: id, function: fn }) => ok(await control.deleteFunction(id as string, fn as string)));

  tool('cubibase_deploy_function', 'functions', 'write', {
    description: 'Build the current source into a new deployment and activate it. Poll cubibase_list_deployments until status is ready/active.',
    inputSchema: { projectId, function: z.string() },
  }, async ({ projectId: id, function: fn }) => ok(await control.deployFunction(id as string, fn as string)));

  tool('cubibase_list_deployments', 'functions', 'read', {
    description: 'List a function\'s versioned deployments with build status.',
    inputSchema: { projectId, function: z.string() },
  }, async ({ projectId: id, function: fn }) => ok(await control.listDeployments(id as string, fn as string)));

  tool('cubibase_activate_deployment', 'functions', 'write', {
    description: 'Roll back or forward by activating a specific ready deployment.',
    inputSchema: { projectId, function: z.string(), deploymentId: z.string() },
  }, async ({ projectId: id, function: fn, deploymentId }) =>
    ok(await control.activateDeployment(id as string, fn as string, deploymentId as string)));

  tool('cubibase_set_function_secret', 'functions', 'write', {
    description: 'Set an encrypted secret available to the function as ctx.env.NAME. Redeploy for running versions to pick it up.',
    inputSchema: { projectId, function: z.string(), name: z.string(), value: z.string() },
  }, async ({ projectId: id, function: fn, name, value }) =>
    ok(await control.setFunctionSecret(id as string, fn as string, name as string, value as string)));

  tool('cubibase_delete_function_secret', 'functions', 'write', {
    description: 'Delete a function secret by name.',
    inputSchema: { projectId, function: z.string(), name: z.string() },
  }, async ({ projectId: id, function: fn, name }) => ok(await control.deleteFunctionSecret(id as string, fn as string, name as string)));

  tool('cubibase_create_function_trigger', 'functions', 'write', {
    description: 'Attach a trigger. kind=http: config {}. kind=database: {table, events:[INSERT|UPDATE|DELETE], schema?, includeOldRecord?}. kind=storage: {bucket, events:[...], prefix?}. kind=schedule: {cron, timezone?}.',
    inputSchema: {
      projectId,
      function: z.string(),
      kind: z.enum(['http', 'database', 'storage', 'schedule']),
      enabled: z.boolean().optional(),
      config: z.record(z.string(), z.unknown()).optional(),
    },
  }, async ({ projectId: id, function: fn, ...input }) => ok(await control.createFunctionTrigger(id as string, fn as string, input as never)));

  tool('cubibase_update_function_trigger', 'functions', 'write', {
    description: 'Enable/disable a function trigger or change its config.',
    inputSchema: {
      projectId,
      function: z.string(),
      triggerId: z.string(),
      enabled: z.boolean().optional(),
      config: z.record(z.string(), z.unknown()).optional(),
    },
  }, async ({ projectId: id, function: fn, triggerId, ...input }) =>
    ok(await control.updateFunctionTrigger(id as string, fn as string, triggerId as string, input)));

  tool('cubibase_delete_function_trigger', 'functions', 'write', {
    description: 'Remove a function trigger.',
    inputSchema: { projectId, function: z.string(), triggerId: z.string() },
  }, async ({ projectId: id, function: fn, triggerId }) => ok(await control.deleteFunctionTrigger(id as string, fn as string, triggerId as string)));

  tool('cubibase_test_function', 'functions', 'write', {
    description: 'Invoke a function in test mode (counts against quotas). Send an HTTP-style request or a trigger event payload.',
    inputSchema: {
      projectId,
      function: z.string(),
      method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).optional(),
      path: z.string().optional(),
      headers: z.record(z.string(), z.string()).optional(),
      body: z.string().nullable().optional(),
      event: z.record(z.string(), z.unknown()).nullable().optional().describe('Simulated database/storage/schedule event'),
    },
  }, async ({ projectId: id, function: fn, ...input }) => ok(await control.testFunction(id as string, fn as string, input as never)));

  tool('cubibase_function_executions', 'functions', 'read', {
    description: 'Search function execution logs: filter by functionId, trigger kind, status (success/error/timeout).',
    inputSchema: {
      projectId,
      functionId: z.string().optional(),
      trigger: z.string().optional(),
      status: z.string().optional(),
      limit: z.number().int().min(1).max(200).optional(),
      offset: z.number().int().min(0).optional(),
    },
  }, async ({ projectId: id, ...query }) => ok(await control.functionExecutions(id as string, query as never)));

  tool('cubibase_function_execution', 'functions', 'read', {
    description: 'Get one execution with logs, duration, and error detail.',
    inputSchema: { projectId, executionId: z.string() },
  }, async ({ projectId: id, executionId }) => ok(await control.functionExecution(id as string, executionId as string)));

  // ---- Messaging (project email) ------------------------------------------------
  // Management tools use the control token; sending/reading messages uses
  // the project SECRET key exactly like the data group. Without a verified
  // SMTP provider the restricted testing provider applies (verified project
  // team members only). Every accepted recipient counts against the org's
  // custom email quota; Authentication emails are separate and included.

  tool('cubibase_messaging_smtp', 'messaging', 'read', {
    description: 'Project SMTP provider status: configured sender, verification state, and the restricted testing-provider rules. Credentials are write-only and never returned.',
    inputSchema: { projectId },
  }, async ({ projectId: id }) => ok(await control.messagingSmtp(id as string)));

  tool('cubibase_set_messaging_smtp', 'messaging', 'write', {
    description: 'Configure the project SMTP provider (host, port 465 tls / 587 starttls, credentials, sender). The password is stored encrypted and never returned. The engine validates the connection and blocks private/internal hosts (SSRF guard). After saving, call cubibase_verify_messaging_smtp.',
    inputSchema: {
      projectId,
      host: z.string().describe('Public SMTP hostname, e.g. smtp.postmarkapp.com'),
      port: z.union([z.literal(465), z.literal(587)]),
      tlsMode: z.enum(['tls', 'starttls']).describe('tls for 465, starttls for 587'),
      username: z.string(),
      password: z.string().describe('Write-only; stored in the secrets store'),
      senderName: z.string().optional(),
      senderEmail: z.string().describe('Verified sender address at your provider'),
      replyTo: z.string().optional(),
    },
  }, async ({ projectId: id, ...input }) => ok(await control.saveMessagingSmtp(id as string, input as never)));

  tool('cubibase_verify_messaging_smtp', 'messaging', 'write', {
    description: 'Re-validate the saved SMTP connection and update its status (active/failed).',
    inputSchema: { projectId },
  }, async ({ projectId: id }) => ok(await control.verifyMessagingSmtp(id as string)));

  tool('cubibase_messaging_test_email', 'messaging', 'write', {
    description: 'Send a provider test email (defaults to your account email). Recipient rules: configured sender address or a verified project team member.',
    inputSchema: { projectId, recipient: z.string().optional() },
  }, async ({ projectId: id, recipient }) => ok(await control.sendMessagingTestEmail(id as string, recipient as string | undefined)));

  tool('cubibase_delete_messaging_smtp', 'messaging', 'write', {
    description: 'Remove the project SMTP provider and its stored credentials. Sending falls back to the restricted testing provider (team members only).',
    inputSchema: { projectId },
  }, async ({ projectId: id }) => ok(await control.deleteMessagingSmtp(id as string)));

  tool('cubibase_messaging_branding', 'messaging', 'read', {
    description: 'Project email branding (app name, logo URL, brand color, header/footer, website, support email). Applied to system and custom emails.',
    inputSchema: { projectId },
  }, async ({ projectId: id }) => ok(await control.messagingBranding(id as string)));

  tool('cubibase_set_messaging_branding', 'messaging', 'write', {
    description: 'Set project email branding. logoUrl must be an already-hosted safe asset URL (e.g. a public storage object on the project); the engine never fetches URLs server-side. brandColor is #RRGGBB.',
    inputSchema: {
      projectId,
      appName: z.string().optional(),
      logoUrl: z.string().optional(),
      brandColor: z.string().optional().describe('#RRGGBB'),
      headerText: z.string().optional(),
      footerText: z.string().optional(),
      websiteUrl: z.string().optional(),
      supportEmail: z.string().optional(),
    },
  }, async ({ projectId: id, ...input }) => ok(await control.saveMessagingBranding(id as string, input)));

  tool('cubibase_list_messaging_system_templates', 'messaging', 'read', {
    description: 'List protected Authentication system templates (confirm, reset, OTP, email-change, security notices). Read-only: branding applies, bodies are not editable, never count against quotas.',
    inputSchema: { projectId },
  }, async ({ projectId: id }) => ok(await control.listMessagingSystemTemplates(id as string)));

  tool('cubibase_list_email_templates', 'messaging', 'read', {
    description: 'List the project\'s custom email templates (key, name, subject, body, detected {{variables}}).',
    inputSchema: { projectId },
  }, async ({ projectId: id }) => ok(await control.listEmailTemplates(id as string)));

  tool('cubibase_create_email_template', 'messaging', 'write', {
    description: 'Create a custom email template. Bodies use logic-less {{variable}} interpolation (escaped; no code execution). Raw HTML is rejected — html is a plain-text twin that gets escaped automatically. Plan quota applies (Free 5 / Pro 50 / Business 250 per project).',
    inputSchema: {
      projectId,
      key: z.string().describe('Stable lowercase slug used by sendEmail({ template })'),
      name: z.string(),
      subject: z.string().describe('May contain {{variables}}'),
      text: z.string().describe('Plain-text body with {{variables}}'),
      html: z.string().optional().describe('Plain-text twin for the HTML part; raw HTML is rejected'),
    },
  }, async ({ projectId: id, ...input }) => ok(await control.createEmailTemplate(id as string, input as never)));

  tool('cubibase_update_email_template', 'messaging', 'write', {
    description: 'Update a custom template\'s name/subject/text/html (key is immutable).',
    inputSchema: {
      projectId,
      template: z.string().describe('Template id or key'),
      name: z.string().optional(),
      subject: z.string().optional(),
      text: z.string().optional(),
      html: z.string().optional(),
    },
  }, async ({ projectId: id, template, ...input }) => ok(await control.updateEmailTemplate(id as string, template as string, input)));

  tool('cubibase_delete_email_template', 'messaging', 'write', {
    description: 'Delete a custom template by id or key, freeing a quota slot.',
    inputSchema: { projectId, template: z.string() },
  }, async ({ projectId: id, template }) => ok(await control.deleteEmailTemplate(id as string, template as string)));

  tool('cubibase_preview_email_template', 'messaging', 'read', {
    description: 'Render a saved template with sample or provided variables (subject/text/html with branding applied). Never sends, never charges quota.',
    inputSchema: {
      projectId,
      template: z.string(),
      variables: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
    },
  }, async ({ projectId: id, template, variables }) =>
    ok(await control.previewEmailTemplate(id as string, template as string, variables as Record<string, string | number | boolean> | undefined)));

  tool('cubibase_send_email', 'messaging', 'write', {
    description: 'Send a custom transactional email over the project data plane as the service actor (requires CUBIBASE_SERVICE_KEY). Returns a queued message id — poll cubibase_get_message for delivery. To/CC/BCC are deduped; each recipient counts against the org custom email quota. Provide template+variables OR subject+text (raw HTML rejected). Without SMTP, recipients must be verified project team members. idempotencyKey replays return the original message without re-charging. attachments reference objects already in project Storage (upload first with cubibase_storage tools): { bucket, path, filename? } — CubiBase reads the bytes server-side at delivery; max 5 files, 10 MB each, 20 MB total; requires a configured SMTP provider.',
    inputSchema: {
      projectId,
      to: z.union([z.string(), z.array(z.string()).min(1)]),
      cc: z.union([z.string(), z.array(z.string())]).optional(),
      bcc: z.union([z.string(), z.array(z.string())]).optional(),
      subject: z.string().optional(),
      text: z.string().optional(),
      template: z.string().optional().describe('Custom template key (mutually exclusive with subject/text)'),
      variables: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
      attachments: z.array(z.object({
        bucket: z.string().describe('Bucket name in this project'),
        path: z.string().describe('Logical object path, e.g. invoices/2026-11.pdf (must be uploaded/ready)'),
        filename: z.string().optional().describe('Display filename in the email; defaults to the path basename'),
      })).min(1).max(5).optional().describe('Storage attachment references — never inline bytes'),
      idempotencyKey: z.string().optional(),
    },
  }, async ({ projectId: id, ...input }) => {
    const data = await dataClientFor(id as string);
    return ok(await data.sendEmail(input as never));
  });

  tool('cubibase_get_message', 'messaging', 'read', {
    description: 'Get one custom message by id with per-recipient delivery status (requires CUBIBASE_SERVICE_KEY). Statuses: queued, processing, accepted, failed, unknown, cancelled.',
    inputSchema: { projectId, messageId: z.string() },
  }, async ({ projectId: id, messageId }) => {
    const data = await dataClientFor(id as string);
    return ok(await data.getMessage(messageId as string));
  });

  tool('cubibase_list_messages', 'messaging', 'read', {
    description: 'List the project\'s custom messages, newest first (requires CUBIBASE_SERVICE_KEY). Filter by delivery status.',
    inputSchema: {
      projectId,
      status: z.enum(['queued', 'processing', 'accepted', 'failed', 'unknown', 'cancelled']).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      offset: z.number().int().min(0).optional(),
    },
  }, async ({ projectId: id, ...query }) => {
    const data = await dataClientFor(id as string);
    return ok(await data.listMessages(query as never));
  });

  // ---- Data API (service actor) ------------------------------------------------

  tool('cubibase_data_list', 'data', 'read', {
    description: 'List rows over the project Data API as the service actor (requires CUBIBASE_SERVICE_KEY). RLS applies: only rows a service policy grants are visible.',
    inputSchema: {
      projectId,
      table,
      limit: z.number().int().min(1).max(1000).optional(),
      filters: z.record(z.string(), z.string()).optional().describe('column=op.value entries, e.g. { "status": "eq.active" }, { "status": "in.(a,b)" }, { "or": "(status.eq.a,status.eq.b)" }; not. prefix negates'),
    },
  }, async ({ projectId: id, table: name, limit, filters }) => {
    const data = await dataClientFor(id as string);
    return ok(await data.list(name as string, { limit: limit as number | undefined, filters: filters as Record<string, string> | undefined }));
  });

  tool('cubibase_data_rpc', 'data', 'write', {
    description: 'Call a public function over the Data API as the service actor (requires CUBIBASE_SERVICE_KEY).',
    inputSchema: { projectId, name: z.string(), args: z.record(z.string(), z.unknown()).optional() },
  }, async ({ projectId: id, name, args }) => {
    const data = await dataClientFor(id as string);
    return ok(await data.rpc(name as string, (args as Record<string, unknown>) ?? {}));
  });

  tool('cubibase_data_openapi', 'data', 'read', {
    description: 'Fetch the project Data API OpenAPI 3.1 document generated from the live schema: exposed tables, columns, filters, and callable functions.',
    inputSchema: { projectId },
  }, async ({ projectId: id }) => {
    const project = await control.getProject(id as string);
    const scheme = (options.baseUrl ?? 'https://api.cubibase.com').startsWith('http://') ? 'http' : 'https';
    const key = options.serviceKey ?? (await control.listApiKeys(id as string)).keys.find((k) => k.kind === 'publishable' && !k.revokedAt)?.publishableKey;
    if (!key) throw new CubiBaseError(400, 'no_api_key', 'Project has no publishable key; create one in the console.');
    const data = new DataClient({ baseUrl: `${scheme}://${project.apiHostname}`, publishableKey: key });
    return ok(await data.openapi());
  });

  // ---- Keys, logs, usage ---------------------------------------------------------

  tool('cubibase_list_api_keys', 'observability', 'read', {
    description: 'List project API keys (publishable values and secret prefixes; secret material is never returned).',
    inputSchema: { projectId },
  }, async ({ projectId: id }) => ok(await control.listApiKeys(id as string)));

  tool('cubibase_create_api_key', 'observability', 'write', {
    description: 'Create a project API key. kind=secret returns the cb_sec_ value ONCE (service actor for server-side Data API calls); publishable keys identify the project in clients.',
    inputSchema: {
      projectId,
      kind: z.enum(['publishable', 'secret']),
      name: z.string().optional(),
    },
  }, async ({ projectId: id, kind, name }) =>
    ok(await control.createApiKey(id as string, kind as 'publishable' | 'secret', (name as string) ?? 'secret')));

  tool('cubibase_revoke_api_key', 'observability', 'write', {
    description: 'Revoke an API key by id. Requests using it fail immediately.',
    inputSchema: { projectId, keyId: z.string() },
  }, async ({ projectId: id, keyId }) => {
    await control.revokeApiKey(id as string, keyId as string);
    return ok({ revoked: true, keyId });
  });

  tool('cubibase_request_logs', 'observability', 'read', {
    description: 'Search Data API request logs. Useful filters: status, errorCode, path, userId, minDurationMs, limit.',
    inputSchema: {
      projectId,
      status: z.number().int().optional(),
      errorCode: z.string().optional(),
      limit: z.number().int().min(1).max(200).optional(),
    },
  }, async ({ projectId: id, ...query }) => ok(await control.requestLogs(id as string, query as never)));

  tool('cubibase_audit_logs', 'observability', 'read', {
    description: 'Search console audit logs (who changed what). Filters: action, actor, limit.',
    inputSchema: {
      projectId,
      action: z.string().optional(),
      limit: z.number().int().min(1).max(200).optional(),
    },
  }, async ({ projectId: id, ...query }) => ok(await control.auditLogs(id as string, query as never)));

  tool('cubibase_usage', 'observability', 'read', {
    description: 'Account consumption vs plan quotas, per-project usage, and suspension state.',
    inputSchema: {},
  }, async () => ok(await control.usage()));

  tool('cubibase_list_notifications', 'observability', 'read', {
    description: 'Your CubiBase account notification center (quota warnings, billing events, security notices, messaging suspensions). Filter by category or unread.',
    inputSchema: {
      category: z.string().optional(),
      unread: z.boolean().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
  }, async (query) => ok(await control.listNotifications(query as never)));

  tool('cubibase_additional_usage', 'observability', 'read', {
    description:
      'V4.5 additional usage (optional metered overages): organization settings (enabled, spending limit, acceptance), per-resource usage/excess/estimated cost, and the estimated next invoice. Read-only — enabling overages or changing spending limits is a financial consent action the organization owner must do in Console → Billing → Additional Usage. Overages are disabled by default and unavailable on Free.',
    inputSchema: {},
  }, async () =>
    ok({
      settings: await control.overageSettings(),
      usage: await control.overageUsage(),
      invoicePreview: await control.overageInvoicePreview(),
    }));

  // ---- Docs search (offline) ------------------------------------------------------

  tool('cubibase_search_docs', 'docs', 'read', {
    description: 'Search the bundled CubiBase documentation (same content as cubibase.com/docs). Returns ranked pages with excerpts and URLs; fetch {url}.md for full markdown. Works offline, no token scopes needed.',
    inputSchema: {
      query: z.string().describe('Search terms, e.g. "signed url", "rls policy", "cron trigger"'),
      limit: z.number().int().min(1).max(10).optional(),
    },
  }, async ({ query, limit }) => ok(searchDocs(query as string, (limit as number) ?? 5)));

  return server;
}
