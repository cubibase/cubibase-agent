import { HttpTransport, type RequestOptions } from './http.js';
import { CubiBaseError } from './errors.js';

export interface Project {
  id: string;
  name: string;
  slug: string;
  region: string;
  status: string;
  apiHostname: string;
  createdAt: string;
  role?: string;
}

export interface AccessToken {
  id: string;
  name: string;
  tokenPrefix: string;
  scope: 'read' | 'write' | 'admin';
  projectId: string | null;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface Column {
  name: string;
  dataType: string;
  notNull: boolean;
  isPrimary: boolean;
  defaultExpr: string | null;
}

export interface Table {
  name: string;
  schema: string;
  columns: Column[];
  primaryKey: string[];
}

export interface ApiKey {
  id: string;
  kind: 'publishable' | 'secret';
  name: string;
  keyPrefix: string;
  publishableKey: string | null;
  createdAt: string;
  revokedAt: string | null;
}

export interface Bucket {
  id: string;
  name: string;
  public: boolean;
  fileSizeLimitBytes: number | null;
  allowedMimeTypes: string[] | null;
  createdAt: string;
  updatedAt: string;
}

export interface UploadSession {
  uploadId: string;
  objectId: string;
  bucket: string;
  path: string;
  /** Presigned S3 POST: send every field, then the file part named "file". */
  upload: { url: string; fields: Record<string, string>; key: string; method: 'POST' };
  expiresAt: string;
  completeUrl: string;
}

export interface ColumnInput {
  name: string;
  /**
   * uuid, text, varchar, char, smallint, integer, bigint, numeric, real,
   * double, boolean, date, time, timestamp, timestamptz, interval, json,
   * jsonb, bytea, inet, or enum.
   */
  type: string;
  /** varchar and char. */
  length?: number;
  /** numeric digits, or fractional seconds of a time type. */
  precision?: number;
  scale?: number;
  /** The enum type when type is "enum". */
  enum?: { schema?: string; name: string };
  array?: boolean;
  primaryKey?: boolean;
  nullable?: boolean;
  /** Auto-incrementing integer. */
  identity?: boolean;
  /** gen_random_uuid(), now(), true, false, or a literal in { value }. */
  default?: string | { value: string | number | boolean };
}

export type ForeignKeyAction = 'no_action' | 'restrict' | 'cascade' | 'set_null' | 'set_default';

export interface TableInput {
  name: string;
  /** public (default) or one of your own schemas. */
  schema?: string;
  columns: ColumnInput[];
  /** Several columns, or an order other than the columns'. */
  primaryKey?: string[];
  unique?: Array<{ name?: string; columns: string[] }>;
  foreignKeys?: Array<{
    name?: string;
    columns: string[];
    references: { schema?: string; table: string; columns: string[] };
    onDelete?: ForeignKeyAction;
    onUpdate?: ForeignKeyAction;
  }>;
  indexes?: Array<{
    name: string;
    method?: string;
    unique?: boolean;
    columns: Array<{ column: string; order?: 'ASC' | 'DESC'; nulls?: 'FIRST' | 'LAST' }>;
  }>;
}

export interface ImportFileInput {
  sizeBytes: number;
  /** Lowercase hex. */
  sha256: string;
  rowCount?: number;
}

export interface DatabaseImportInput {
  kind: 'database';
  enums?: Array<{ schema?: string; name: string; labels: string[] }>;
  tables: Array<TableInput & { file: ImportFileInput }>;
}

export interface CsvImportInput {
  kind: 'csv';
  /** Add the rows to this table... */
  target?: { schema?: string; table: string };
  /** ...or create it first. */
  create?: TableInput;
  delimiter?: string;
  /** Every header of the file, in order. column null skips it. */
  columns: Array<{ header: string; column: string | null }>;
  file: ImportFileInput;
}

export type ImportInput = DatabaseImportInput | CsvImportInput;

export interface ImportCheck {
  ok: boolean;
  problems: Array<{ code: string; message: string; table?: string }>;
  schemasToCreate: string[];
  files: number;
  totalBytes: number;
}

export interface ImportStatus {
  id: string;
  kind: 'database' | 'csv';
  status: 'awaiting_upload' | 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled' | 'expired';
  tables: Array<{ table: string; sizeBytes: number; expectedRows: number | null }>;
  totalBytes: number;
  progress: { step: string; table?: string; tablesDone: number; tablesTotal: number } | null;
  result: { tables: Array<{ table: string; rows: number }>; rows: number; schemasCreated: string[] } | null;
  error: { code: string; message: string; table?: string; line?: number; column?: string } | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  expiresAt: string;
}

export interface ImportUpload {
  index: number;
  table: string;
  url: string;
  fields: Record<string, string>;
  contentType: string;
  expiresAt: string;
}

export interface CreateFunctionInput {
  name: string;
  description?: string;
  language?: 'typescript' | 'javascript';
  sourceCode?: string;
  templateId?: string;
  httpAuthMode?: 'public' | 'jwt' | 'api_key' | 'internal';
  signatureMode?: 'none' | 'hmac' | 'custom';
  timeoutSeconds?: number;
  memoryMb?: number;
  createHttpTrigger?: boolean;
}

export interface UpdateFunctionInput {
  description?: string;
  language?: 'typescript' | 'javascript';
  sourceCode?: string;
  enabled?: boolean;
  httpAuthMode?: 'public' | 'jwt' | 'api_key' | 'internal';
  signatureMode?: 'none' | 'hmac' | 'custom';
  timeoutSeconds?: number;
  memoryMb?: number;
}

export interface ControlClientOptions {
  /** Control plane base URL, e.g. https://api.cubibase.com */
  baseUrl?: string;
  /** Personal access token (cb_pat_...) or session JWT. */
  token?: string;
  fetchImpl?: typeof fetch;
}

/**
 * CubiBase Control API client. Authenticate with a personal access token
 * created in the console (Account → Access tokens) or via POST /v1/auth/tokens.
 */
export class ControlClient {
  readonly http: HttpTransport;

  constructor(options: ControlClientOptions = {}) {
    this.http = new HttpTransport({
      baseUrl: options.baseUrl ?? 'https://api.cubibase.com',
      token: options.token,
      fetchImpl: options.fetchImpl,
    });
  }

  private req<T>(path: string, options?: RequestOptions): Promise<T> {
    return this.http.request<T>(path, options);
  }

  // ---- Projects ----------------------------------------------------------

  listProjects(): Promise<{ projects: Project[] }> {
    return this.req('/v1/projects');
  }

  getProject(projectId: string): Promise<Project> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}`);
  }

  createProject(input: { name: string; slug?: string; region?: string }): Promise<Project> {
    return this.req('/v1/projects', { method: 'POST', body: input });
  }

  updateProject(projectId: string, input: { name?: string; region?: string }): Promise<Project> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}`, { method: 'PATCH', body: input });
  }

  deleteProject(projectId: string, slug: string): Promise<void> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}`, {
      method: 'DELETE',
      body: { confirm: `delete ${slug}` },
    });
  }

  provisioning(projectId: string): Promise<{ status: string; failureReason: string | null }> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/provisioning`);
  }

  // ---- Schema ------------------------------------------------------------

  listTables(projectId: string, schema = 'public'): Promise<{ tables: Table[] }> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/tables`, { query: { schema } });
  }

  /** A schema of your own. Its tables are not served by the Data API. */
  createSchema(projectId: string, input: { name: string }): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/schemas`, { method: 'POST', body: input });
  }

  createTable(
    projectId: string,
    input: TableInput & { rlsUserColumn?: string },
  ): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/tables`, { method: 'POST', body: input });
  }

  addColumn(projectId: string, table: string, column: ColumnInput, schema?: string): Promise<unknown> {
    return this.req(
      `/v1/projects/${encodeURIComponent(projectId)}/tables/${encodeURIComponent(table)}/columns`,
      { method: 'POST', body: column, query: { schema } },
    );
  }

  dropColumn(projectId: string, table: string, column: string, schema?: string): Promise<void> {
    return this.req(
      `/v1/projects/${encodeURIComponent(projectId)}/tables/${encodeURIComponent(table)}/columns/${encodeURIComponent(column)}`,
      { method: 'DELETE', query: { schema } },
    );
  }

  setExposure(
    projectId: string,
    table: string,
    exposure: { select: boolean; insert: boolean; update: boolean; delete: boolean },
  ): Promise<unknown> {
    return this.req(
      `/v1/projects/${encodeURIComponent(projectId)}/tables/${encodeURIComponent(table)}/exposure`,
      { method: 'POST', body: exposure },
    );
  }

  listPolicies(projectId: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/policies`);
  }

  createPolicy(
    projectId: string,
    input: {
      table: string;
      name: string;
      command?: string;
      /** api (Data API), sql (Console), owner (table owner: SECURITY DEFINER functions, e.g. auth trigger functions). */
      roles?: Array<'api' | 'sql' | 'owner'>;
      using?: string;
      withCheck?: string;
    },
  ): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/policies`, { method: 'POST', body: input });
  }

  dropPolicy(projectId: string, table: string, policy: string): Promise<void> {
    return this.req(
      `/v1/projects/${encodeURIComponent(projectId)}/tables/${encodeURIComponent(table)}/policies/${encodeURIComponent(policy)}`,
      { method: 'DELETE' },
    );
  }

  // ---- Database triggers ---------------------------------------------------

  listDbTriggers(projectId: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/db-triggers`);
  }

  createDbTrigger(
    projectId: string,
    input: {
      /** public (default), a custom schema, or auth (AFTER only, SECURITY DEFINER function). */
      schema?: string;
      table: string;
      name: string;
      events: Array<'INSERT' | 'UPDATE' | 'DELETE' | 'TRUNCATE'>;
      function: string;
      timing?: 'BEFORE' | 'AFTER' | 'INSTEAD OF';
      level?: 'ROW' | 'STATEMENT';
      updateColumns?: string[];
      when?: string;
      constraint?: boolean;
      deferrable?: boolean;
      initiallyDeferred?: boolean;
    },
  ): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/db-triggers`, { method: 'POST', body: input });
  }

  setDbTriggerEnabled(
    projectId: string,
    table: string,
    trigger: string,
    enabled: boolean,
    schema?: string,
  ): Promise<unknown> {
    return this.req(
      `/v1/projects/${encodeURIComponent(projectId)}/tables/${encodeURIComponent(table)}/triggers/${encodeURIComponent(trigger)}/enabled`,
      { method: 'POST', body: { enabled }, query: { schema } },
    );
  }

  dropDbTrigger(projectId: string, table: string, trigger: string, schema?: string): Promise<void> {
    return this.req(
      `/v1/projects/${encodeURIComponent(projectId)}/tables/${encodeURIComponent(table)}/triggers/${encodeURIComponent(trigger)}`,
      { method: 'DELETE', query: { schema } },
    );
  }

  // ---- Indexes ---------------------------------------------------------------

  listIndexes(projectId: string, schema?: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/indexes`, { query: { schema } });
  }

  createIndex(
    projectId: string,
    input: {
      schema?: string;
      table: string;
      name: string;
      columns?: Array<{ column: string; order?: 'ASC' | 'DESC'; nulls?: 'FIRST' | 'LAST' }>;
      method?: string;
      unique?: boolean;
      expression?: string;
      where?: string;
    },
  ): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/indexes`, { method: 'POST', body: input });
  }

  dropIndex(projectId: string, name: string, schema?: string): Promise<void> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/indexes/${encodeURIComponent(name)}`, { method: 'DELETE', query: { schema } });
  }

  // ---- Types -----------------------------------------------------------------

  listTypes(projectId: string, schema?: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/types`, { query: { schema } });
  }

  createEnumType(projectId: string, input: { schema?: string; name: string; labels: string[] }): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/types/enum`, { method: 'POST', body: input });
  }

  createCompositeType(projectId: string, input: { schema?: string; name: string; attributes: Array<{ name: string; type: string }> }): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/types/composite`, { method: 'POST', body: input });
  }

  addTypeLabel(projectId: string, name: string, input: { label: string; before?: string; after?: string }, schema?: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/types/${encodeURIComponent(name)}/labels`, { method: 'POST', body: input, query: { schema } });
  }

  renameTypeLabel(projectId: string, name: string, input: { from: string; to: string }, schema?: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/types/${encodeURIComponent(name)}/labels/rename`, { method: 'POST', body: input, query: { schema } });
  }

  dropType(projectId: string, name: string, schema?: string): Promise<void> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/types/${encodeURIComponent(name)}`, { method: 'DELETE', query: { schema } });
  }

  // ---- Views -----------------------------------------------------------------

  listViews(projectId: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/views`);
  }

  createView(
    projectId: string,
    input: { name: string; query: string; materialized?: boolean; replace?: boolean; apiSelect?: boolean },
  ): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/views`, { method: 'POST', body: input });
  }

  setViewApiAccess(projectId: string, name: string, enabled: boolean): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/views/${encodeURIComponent(name)}/api-access`, { method: 'POST', body: { enabled } });
  }

  refreshView(projectId: string, name: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/views/${encodeURIComponent(name)}/refresh`, { method: 'POST' });
  }

  dropView(projectId: string, name: string): Promise<void> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/views/${encodeURIComponent(name)}`, { method: 'DELETE' });
  }

  // ---- Rows & SQL (console-grade, sql role) -------------------------------

  listRows(
    projectId: string,
    table: string,
    query: Record<string, string | number | undefined> = {},
  ): Promise<{ rows: Array<Record<string, unknown>> }> {
    return this.req(
      `/v1/projects/${encodeURIComponent(projectId)}/tables/${encodeURIComponent(table)}/rows`,
      { query },
    );
  }

  insertRow(projectId: string, table: string, values: Record<string, unknown>): Promise<unknown> {
    return this.req(
      `/v1/projects/${encodeURIComponent(projectId)}/tables/${encodeURIComponent(table)}/rows`,
      { method: 'POST', body: { values } },
    );
  }

  updateRow(projectId: string, table: string, id: string, values: Record<string, unknown>): Promise<unknown> {
    return this.req(
      `/v1/projects/${encodeURIComponent(projectId)}/tables/${encodeURIComponent(table)}/rows/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: { values } },
    );
  }

  deleteRow(projectId: string, table: string, id: string): Promise<unknown> {
    return this.req(
      `/v1/projects/${encodeURIComponent(projectId)}/tables/${encodeURIComponent(table)}/rows/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
  }

  runSql(projectId: string, sql: string): Promise<{ rows: Array<Record<string, unknown>>; durationMs: number }> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/sql`, { method: 'POST', body: { sql } });
  }

  // ---- SQL functions (RPC) -------------------------------------------------

  createSqlFunction(
    projectId: string,
    input: {
      name: string;
      arguments?: Array<{ name: string; type: string; default?: string }>;
      returnType: string;
      returnsSetof?: boolean;
      language?: 'sql' | 'plpgsql';
      volatility?: 'IMMUTABLE' | 'STABLE' | 'VOLATILE';
      /** DEFINER runs the function as its owner (required for triggers on auth tables). */
      security?: 'INVOKER' | 'DEFINER';
      /** CREATE OR REPLACE an existing function. */
      replace?: boolean;
      body: string;
      apiExecute?: boolean;
    },
  ): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/sql-functions`, { method: 'POST', body: input });
  }

  dropSqlFunction(projectId: string, name: string, args?: string): Promise<void> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/sql-functions/${encodeURIComponent(name)}`, {
      method: 'DELETE',
      query: { args },
    });
  }

  // ---- Storage ---------------------------------------------------------------

  storageUsage(projectId: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/storage/usage`);
  }

  listBuckets(projectId: string): Promise<{ buckets: Bucket[] }> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/storage/buckets`);
  }

  createBucket(
    projectId: string,
    input: { name: string; public?: boolean; fileSizeLimitBytes?: number | null; allowedMimeTypes?: string[] | null },
  ): Promise<Bucket> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/storage/buckets`, { method: 'POST', body: input });
  }

  updateBucket(
    projectId: string,
    bucket: string,
    input: { public?: boolean; fileSizeLimitBytes?: number | null; allowedMimeTypes?: string[] | null },
  ): Promise<Bucket> {
    return this.req(
      `/v1/projects/${encodeURIComponent(projectId)}/storage/buckets/${encodeURIComponent(bucket)}`,
      { method: 'PATCH', body: input },
    );
  }

  deleteBucket(projectId: string, bucket: string): Promise<unknown> {
    return this.req(
      `/v1/projects/${encodeURIComponent(projectId)}/storage/buckets/${encodeURIComponent(bucket)}`,
      { method: 'DELETE' },
    );
  }

  listObjects(
    projectId: string,
    query: { bucket: string; prefix?: string; delimiter?: boolean; limit?: number; offset?: number; search?: string },
  ): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/storage/objects`, { query });
  }

  deleteObject(projectId: string, objectId: string): Promise<{ deleted: boolean; id: string }> {
    return this.req(
      `/v1/projects/${encodeURIComponent(projectId)}/storage/objects/${encodeURIComponent(objectId)}`,
      { method: 'DELETE' },
    );
  }

  /**
   * Move a file to another path in its bucket. Nothing is copied. A path that
   * starts with a user's id makes that user the owner; elsewhere the owner stays.
   */
  moveObject(projectId: string, objectId: string, path: string): Promise<unknown> {
    return this.req(
      `/v1/projects/${encodeURIComponent(projectId)}/storage/objects/${encodeURIComponent(objectId)}/move`,
      { method: 'POST', body: { path } },
    );
  }

  /**
   * Reserve an upload: returns a presigned S3 POST. Bytes go straight to S3
   * (never through the engine); afterwards call completeUpload.
   */
  createUpload(
    projectId: string,
    input: { bucket: string; path: string; sizeBytes: number; mimeType?: string; fileName?: string; overwrite?: boolean },
  ): Promise<UploadSession> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/storage/uploads`, { method: 'POST', body: input });
  }

  completeUpload(projectId: string, uploadId: string): Promise<unknown> {
    return this.req(
      `/v1/projects/${encodeURIComponent(projectId)}/storage/uploads/${encodeURIComponent(uploadId)}/complete`,
      { method: 'POST' },
    );
  }

  /** Public URL for public buckets, signed (expiring) URL for private ones. */
  signObjectUrl(projectId: string, objectId: string, expiresIn?: number): Promise<{ public: boolean; url: string; expiresAt: string | null }> {
    return this.req(
      `/v1/projects/${encodeURIComponent(projectId)}/storage/objects/${encodeURIComponent(objectId)}/sign`,
      { method: 'POST', body: { ...(expiresIn !== undefined ? { expiresIn } : {}) } },
    );
  }

  /**
   * End-to-end file upload for agents and scripts: reserve → presigned S3
   * POST → complete. The multipart POST must carry every presigned field,
   * a Content-Type field matching the declaration, and the bytes as "file".
   */
  async uploadFile(
    projectId: string,
    input: { bucket: string; path: string; content: Uint8Array | string; mimeType?: string; fileName?: string; overwrite?: boolean },
  ): Promise<{ objectId: string; bucket: string; path: string; sizeBytes: number }> {
    const bytes = typeof input.content === 'string' ? new TextEncoder().encode(input.content) : input.content;
    const mimeType = input.mimeType ?? 'application/octet-stream';
    const session = await this.createUpload(projectId, {
      bucket: input.bucket,
      path: input.path,
      sizeBytes: bytes.byteLength,
      mimeType,
      ...(input.fileName !== undefined ? { fileName: input.fileName } : {}),
      overwrite: input.overwrite ?? false,
    });
    const form = new FormData();
    for (const [key, value] of Object.entries(session.upload.fields)) form.append(key, value);
    form.append('Content-Type', mimeType);
    const body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    form.append('file', new Blob([body], { type: mimeType }), input.fileName ?? input.path.split('/').pop() ?? 'file');
    const fetchImpl = this.http.fetchImpl;
    const response = await fetchImpl(session.upload.url, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new CubiBaseError(response.status, 'storage_upload_failed', `S3 rejected the upload (${response.status})`, undefined, { detail: text.slice(0, 500) });
    }
    await this.completeUpload(projectId, session.uploadId);
    return { objectId: session.objectId, bucket: session.bucket, path: session.path, sizeBytes: bytes.byteLength };
  }

  // ---- Imports -------------------------------------------------------------

  listImports(projectId: string): Promise<{ enabled: boolean; imports: ImportStatus[] }> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/imports`);
  }

  getImport(projectId: string, importId: string): Promise<ImportStatus> {
    return this.req(this.importPath(projectId, importId));
  }

  /** Everything that would stop this import. Changes nothing. */
  checkImport(projectId: string, input: ImportInput): Promise<ImportCheck> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/imports/check`, { method: 'POST', body: input });
  }

  createImport(projectId: string, input: ImportInput): Promise<ImportStatus & { uploads: ImportUpload[] }> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/imports`, { method: 'POST', body: input });
  }

  startImport(projectId: string, importId: string): Promise<ImportStatus> {
    return this.req(`${this.importPath(projectId, importId)}/start`, { method: 'POST' });
  }

  cancelImport(projectId: string, importId: string): Promise<ImportStatus> {
    return this.req(`${this.importPath(projectId, importId)}/cancel`, { method: 'POST' });
  }

  /**
   * Creates an import, uploads its files, starts it, and waits for the end.
   * `files[i]` belongs to table i (a CSV import has one file). Resolves with
   * the final status, failed imports included. An error on the way cancels
   * the import, so that it does not block the next one.
   */
  async runImport(
    projectId: string,
    input: ImportInput,
    files: Blob[],
    options: { onStatus?: (status: ImportStatus) => void; pollMs?: number } = {},
  ): Promise<ImportStatus> {
    const { uploads, ...created } = await this.createImport(projectId, input);
    options.onStatus?.(created);
    let status: ImportStatus;
    try {
      await this.uploadImportFiles(projectId, created.id, uploads, files);
      status = await this.startImport(projectId, created.id);
    } catch (err) {
      await this.cancelImport(projectId, created.id).catch(() => undefined);
      throw err;
    }
    let misses = 0;
    while (status.status === 'queued' || status.status === 'running') {
      options.onStatus?.(status);
      await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 2_000));
      try {
        status = await this.getImport(projectId, created.id);
        misses = 0;
      } catch (err) {
        // The import runs on the server: a dropped poll does not stop it.
        const denied = err instanceof CubiBaseError && err.status < 500 && err.status !== 429;
        if (denied || (misses += 1) > 30) throw err;
      }
    }
    options.onStatus?.(status);
    return status;
  }

  private async uploadImportFiles(
    projectId: string,
    importId: string,
    links: ImportUpload[],
    files: Blob[],
  ): Promise<void> {
    let pending = links;
    for (let attempt = 1; ; attempt += 1) {
      const queue = [...pending];
      const errors: unknown[] = [];
      const upload = async () => {
        for (let link = queue.shift(); link; link = queue.shift()) {
          try {
            await this.uploadImportFile(link, files[link.index]);
          } catch (err) {
            errors.push(err);
          }
        }
      };
      await Promise.all([upload(), upload(), upload()]);
      if (errors.length === 0) return;
      if (attempt >= 3) throw errors[0];
      // Asks only for what is missing, with links that have not expired.
      pending = (
        await this.req<{ uploads: ImportUpload[] }>(`${this.importPath(projectId, importId)}/uploads`, { method: 'POST' })
      ).uploads;
      if (pending.length === 0) return;
    }
  }

  private async uploadImportFile(link: ImportUpload, file: Blob | undefined): Promise<void> {
    if (!file) throw new CubiBaseError(400, 'import_file_missing', `No file was given for ${link.table}`);
    const form = new FormData();
    for (const [key, value] of Object.entries(link.fields)) form.append(key, value);
    if (!Object.keys(link.fields).some((key) => key.toLowerCase() === 'content-type')) {
      form.append('Content-Type', link.contentType);
    }
    form.append('file', file, `${link.index}.csv`);
    const response = await this.http.fetchImpl(link.url, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(3_600_000),
    });
    if (!response.ok) {
      throw new CubiBaseError(response.status, 'storage_upload_failed', `The file for ${link.table} was not accepted (${response.status})`);
    }
  }

  private importPath(projectId: string, importId: string): string {
    return `/v1/projects/${encodeURIComponent(projectId)}/imports/${encodeURIComponent(importId)}`;
  }

  // ---- Functions (serverless) --------------------------------------------------

  functionTemplates(): Promise<unknown> {
    return this.req('/v1/function-templates');
  }

  functionsUsage(projectId: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/functions/usage`);
  }

  listFunctions(projectId: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/functions`);
  }

  getFunction(projectId: string, idOrName: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/functions/${encodeURIComponent(idOrName)}`);
  }

  createFunction(projectId: string, input: CreateFunctionInput): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/functions`, { method: 'POST', body: input });
  }

  updateFunction(projectId: string, idOrName: string, input: UpdateFunctionInput): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/functions/${encodeURIComponent(idOrName)}`, { method: 'PATCH', body: input });
  }

  deleteFunction(projectId: string, idOrName: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/functions/${encodeURIComponent(idOrName)}`, { method: 'DELETE' });
  }

  deployFunction(projectId: string, idOrName: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/functions/${encodeURIComponent(idOrName)}/deployments`, { method: 'POST' });
  }

  listDeployments(projectId: string, idOrName: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/functions/${encodeURIComponent(idOrName)}/deployments`);
  }

  activateDeployment(projectId: string, idOrName: string, deploymentId: string): Promise<unknown> {
    return this.req(
      `/v1/projects/${encodeURIComponent(projectId)}/functions/${encodeURIComponent(idOrName)}/deployments/${encodeURIComponent(deploymentId)}/activate`,
      { method: 'POST' },
    );
  }

  setFunctionSecret(projectId: string, idOrName: string, name: string, value: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/functions/${encodeURIComponent(idOrName)}/secrets`, {
      method: 'POST',
      body: { name, value },
    });
  }

  deleteFunctionSecret(projectId: string, idOrName: string, name: string): Promise<unknown> {
    return this.req(
      `/v1/projects/${encodeURIComponent(projectId)}/functions/${encodeURIComponent(idOrName)}/secrets/${encodeURIComponent(name)}`,
      { method: 'DELETE' },
    );
  }

  createFunctionTrigger(
    projectId: string,
    idOrName: string,
    input: { kind: 'http' | 'database' | 'storage' | 'schedule'; enabled?: boolean; config?: Record<string, unknown> },
  ): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/functions/${encodeURIComponent(idOrName)}/triggers`, { method: 'POST', body: input });
  }

  updateFunctionTrigger(
    projectId: string,
    idOrName: string,
    triggerId: string,
    input: { enabled?: boolean; config?: Record<string, unknown> },
  ): Promise<unknown> {
    return this.req(
      `/v1/projects/${encodeURIComponent(projectId)}/functions/${encodeURIComponent(idOrName)}/triggers/${encodeURIComponent(triggerId)}`,
      { method: 'PATCH', body: input },
    );
  }

  deleteFunctionTrigger(projectId: string, idOrName: string, triggerId: string): Promise<unknown> {
    return this.req(
      `/v1/projects/${encodeURIComponent(projectId)}/functions/${encodeURIComponent(idOrName)}/triggers/${encodeURIComponent(triggerId)}`,
      { method: 'DELETE' },
    );
  }

  testFunction(
    projectId: string,
    idOrName: string,
    input: { method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path?: string; headers?: Record<string, string>; body?: string | null; event?: Record<string, unknown> | null } = {},
  ): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/functions/${encodeURIComponent(idOrName)}/test`, { method: 'POST', body: input });
  }

  functionExecutions(
    projectId: string,
    query: { functionId?: string; trigger?: string; status?: string; limit?: number; offset?: number } = {},
  ): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/functions/executions`, { query });
  }

  functionExecution(projectId: string, executionId: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/functions/executions/${encodeURIComponent(executionId)}`);
  }

  // ---- API keys ------------------------------------------------------------

  listApiKeys(projectId: string): Promise<{ keys: ApiKey[] }> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/api-keys`);
  }

  createApiKey(projectId: string, kind: 'publishable' | 'secret', name: string): Promise<ApiKey & { secret?: string }> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/api-keys`, {
      method: 'POST',
      body: { kind, name },
    });
  }

  revokeApiKey(projectId: string, keyId: string): Promise<void> {
    return this.req(
      `/v1/projects/${encodeURIComponent(projectId)}/api-keys/${encodeURIComponent(keyId)}`,
      { method: 'DELETE' },
    );
  }

  // ---- Logs ----------------------------------------------------------------

  requestLogs(projectId: string, query: Record<string, string | number | undefined> = {}): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/logs/requests`, { query });
  }

  auditLogs(projectId: string, query: Record<string, string | number | undefined> = {}): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/logs/audit`, { query });
  }

  // ---- Usage ---------------------------------------------------------------

  usage(): Promise<unknown> {
    return this.req('/v1/usage');
  }

  // ---- Billing: additional usage (V4.5, read-only) --------------------------
  // Activation, deactivation and spending-limit changes are deliberately NOT
  // exposed here: they are financial consent operations that belong to an
  // organization owner/billing admin in the Console.

  /** Public pricing catalog, including the additionalUsage overage rates. */
  billingCatalog(): Promise<unknown> {
    return this.req('/v1/billing/catalog');
  }

  /** Organization overage settings: enabled, spending limit, acceptance history. */
  overageSettings(): Promise<unknown> {
    return this.req('/v1/billing/overage/settings');
  }

  /** Per-resource usage, excess and estimated overage cost for the period. */
  overageUsage(): Promise<unknown> {
    return this.req('/v1/billing/overage/usage');
  }

  /** Estimated next invoice: fixed recurring charges vs variable usage estimates. */
  overageInvoicePreview(): Promise<unknown> {
    return this.req('/v1/billing/overage/invoice-preview');
  }

  // ---- Access tokens (interactive session only) -----------------------------

  listAccessTokens(): Promise<{ tokens: AccessToken[] }> {
    return this.req('/v1/auth/tokens');
  }

  createAccessToken(input: {
    name: string;
    scope?: 'read' | 'write' | 'admin';
    projectId?: string;
    expiresInDays?: number;
  }): Promise<{ token: AccessToken; accessToken: string }> {
    return this.req('/v1/auth/tokens', { method: 'POST', body: input });
  }

  revokeAccessToken(tokenId: string): Promise<void> {
    return this.req(`/v1/auth/tokens/${encodeURIComponent(tokenId)}`, { method: 'DELETE' });
  }

  me(): Promise<{ developer: { id: string; email: string; emailVerified: boolean } }> {
    return this.req('/v1/auth/me');
  }

  // ---- Messaging: SMTP provider (P0.3) --------------------------------------
  // Credentials are WRITE-ONLY: the password is stored in the secrets store
  // and never returned by any endpoint. Without SMTP the restricted testing
  // provider applies (verified project team members only, daily cap).

  messagingSmtp(projectId: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/messaging/smtp`);
  }

  saveMessagingSmtp(
    projectId: string,
    input: {
      host: string;
      port: 465 | 587;
      tlsMode: 'tls' | 'starttls';
      username: string;
      /** Write-only; never returned. */
      password: string;
      senderName?: string | null;
      senderEmail: string;
      replyTo?: string | null;
    },
  ): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/messaging/smtp`, { method: 'PUT', body: input });
  }

  verifyMessagingSmtp(projectId: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/messaging/smtp/verify`, { method: 'POST' });
  }

  /** Test email through the configured provider (recipient defaults to your account email). */
  sendMessagingTestEmail(projectId: string, recipient?: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/messaging/smtp/test-email`, {
      method: 'POST',
      body: recipient ? { recipient } : {},
    });
  }

  deleteMessagingSmtp(projectId: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/messaging/smtp`, { method: 'DELETE' });
  }

  // ---- Messaging: branding ----------------------------------------------------

  messagingBranding(projectId: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/messaging/branding`);
  }

  saveMessagingBranding(
    projectId: string,
    input: {
      appName?: string | null;
      /** Already-hosted safe asset URL (e.g. a public storage object); never fetched server-side. */
      logoUrl?: string | null;
      brandColor?: string | null;
      headerText?: string | null;
      footerText?: string | null;
      websiteUrl?: string | null;
      supportEmail?: string | null;
    },
  ): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/messaging/branding`, { method: 'PUT', body: input });
  }

  deleteMessagingBranding(projectId: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/messaging/branding`, { method: 'DELETE' });
  }

  previewMessagingBranding(projectId: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/messaging/branding/preview`, { method: 'POST' });
  }

  // ---- Messaging: protected system templates (read-only) ----------------------

  listMessagingSystemTemplates(projectId: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/messaging/system-templates`);
  }

  previewMessagingSystemTemplate(projectId: string, key: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/messaging/system-templates/${encodeURIComponent(key)}/preview`);
  }

  // ---- Messaging: custom templates (P0.4) --------------------------------------
  // Logic-less {{variable}} interpolation; raw HTML is rejected (content is
  // escaped). System templates never count against the plan's template quota.

  listEmailTemplates(projectId: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/messaging/templates`);
  }

  getEmailTemplate(projectId: string, idOrKey: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/messaging/templates/${encodeURIComponent(idOrKey)}`);
  }

  createEmailTemplate(
    projectId: string,
    input: { key: string; name: string; subject: string; text: string; html?: string | null },
  ): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/messaging/templates`, { method: 'POST', body: input });
  }

  updateEmailTemplate(
    projectId: string,
    idOrKey: string,
    input: { name?: string; subject?: string; text?: string; html?: string | null },
  ): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/messaging/templates/${encodeURIComponent(idOrKey)}`, { method: 'PUT', body: input });
  }

  deleteEmailTemplate(projectId: string, idOrKey: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/messaging/templates/${encodeURIComponent(idOrKey)}`, { method: 'DELETE' });
  }

  duplicateEmailTemplate(projectId: string, idOrKey: string, newKey: string): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/messaging/templates/${encodeURIComponent(idOrKey)}/duplicate`, {
      method: 'POST',
      body: { key: newKey },
    });
  }

  /** Rendered preview with sample (or provided) variables; never sends. */
  previewEmailTemplate(
    projectId: string,
    idOrKey: string,
    variables?: Record<string, string | number | boolean>,
  ): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/messaging/templates/${encodeURIComponent(idOrKey)}/preview`, {
      method: 'POST',
      body: variables ? { variables } : {},
    });
  }

  /** Test-send a saved template through the custom lane (billable; team/sender recipient rules). */
  testEmailTemplate(
    projectId: string,
    idOrKey: string,
    input: { recipient?: string; variables?: Record<string, string | number | boolean> } = {},
  ): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/messaging/templates/${encodeURIComponent(idOrKey)}/test-email`, {
      method: 'POST',
      body: input,
    });
  }

  /** Preview an unsaved draft (editor live preview); never sends. */
  previewEmailTemplateDraft(
    projectId: string,
    input: { name: string; subject: string; text: string; html?: string | null; variables?: Record<string, string | number | boolean> },
  ): Promise<unknown> {
    return this.req(`/v1/projects/${encodeURIComponent(projectId)}/messaging/templates/preview`, { method: 'POST', body: input });
  }

  // ---- Notifications (developer account notification center) ------------------

  listNotifications(
    query: { category?: string; unread?: boolean; limit?: number; offset?: number } = {},
  ): Promise<unknown> {
    return this.req('/v1/notifications', { query });
  }

  notificationsUnreadCount(): Promise<unknown> {
    return this.req('/v1/notifications/unread-count');
  }

  markNotificationRead(id: string): Promise<unknown> {
    return this.req(`/v1/notifications/${encodeURIComponent(id)}/read`, { method: 'POST' });
  }

  markAllNotificationsRead(): Promise<unknown> {
    return this.req('/v1/notifications/read-all', { method: 'POST' });
  }

  notificationPreferences(): Promise<unknown> {
    return this.req('/v1/notifications/preferences');
  }

  updateNotificationPreference(
    category: string,
    input: { emailEnabled?: boolean; inappEnabled?: boolean },
  ): Promise<unknown> {
    return this.req(`/v1/notifications/preferences/${encodeURIComponent(category)}`, { method: 'PATCH', body: input });
  }
}
