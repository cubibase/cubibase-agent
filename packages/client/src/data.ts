import { HttpTransport } from './http.js';

export interface DataClientOptions {
  /** Project API origin, e.g. https://my-app.api.cubibase.com */
  baseUrl: string;
  /** Publishable key (cb_pub_...) — identifies the project. */
  publishableKey?: string;
  /** End-user JWT, or secret key (cb_sec_...) for trusted server-side access. */
  token?: string;
  fetchImpl?: typeof fetch;
}

export interface SendEmailInput {
  /** One address or a list; normalized + deduped across to/cc/bcc. */
  to: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  /** Required with text when template is not used. */
  subject?: string;
  /** Plain-text body (required when template is not used). */
  text?: string;
  /** Plain-text twin for HTML clients; raw HTML is rejected — content is escaped automatically. */
  html?: string;
  /** Custom template key (mutually exclusive with subject/text/html). */
  template?: string;
  /** Values for the template's {{variables}} (strings, numbers, booleans). */
  variables?: Record<string, string | number | boolean>;
  /**
   * Storage attachments: references to objects in THIS project's Storage.
   * CubiBase reads the bytes server-side at delivery — upload the file
   * first (client.storage), then reference bucket + path here. Limits:
   * 5 files, 10 MB each, 20 MB total. Requires a configured SMTP provider.
   */
  attachments?: EmailAttachmentInput[];
  /** Replays return the original message id without re-sending or re-charging. */
  idempotencyKey?: string;
}

export interface EmailAttachmentInput {
  /** Bucket name (or id) in this project. */
  bucket: string;
  /** Logical object path, e.g. "invoices/2026-11.pdf". Must be ready (uploaded). */
  path: string;
  /** Display filename in the email; defaults to the path's basename. */
  filename?: string;
}

export interface SendEmailResult {
  id: string;
  status: string;
  recipients: number;
  duplicate: boolean;
}

export interface MessageRecipient {
  kind: 'to' | 'cc' | 'bcc';
  address: string;
  status: string;
  failureCode: string | null;
  acceptedAt: string | null;
}

export interface EmailMessage {
  id: string;
  status: 'queued' | 'processing' | 'accepted' | 'failed' | 'unknown' | 'cancelled';
  templateKey: string | null;
  idempotencyKey: string | null;
  attempt: number;
  failureCode: string | null;
  failureClass: string | null;
  recipients?: MessageRecipient[];
  createdAt: string;
  completedAt: string | null;
}

export interface ListOptions {
  select?: string;
  order?: string;
  limit?: number;
  offset?: number;
  /**
   * Column filters: { status: 'eq.active', age: 'gte.18' }.
   * Operators: eq, neq, gt, gte, lt, lte, like, ilike, is, in, cs, cd, ov,
   * match, imatch, fts, plfts, phfts, wfts; `not.` prefix negates; `in` takes
   * a list ('in.(a,b)'). Boolean trees: { or: '(status.eq.a,status.eq.b)' }.
   */
  filters?: Record<string, string>;
}

/**
 * CubiBase Data API client for one project. Rows are returned unwrapped
 * from the { data } envelope. RLS always applies: user tokens see their own
 * rows; a secret key acts as the service actor (cubibase.role = 'service').
 */
export class DataClient {
  readonly http: HttpTransport;

  constructor(options: DataClientOptions) {
    const headers: Record<string, string> = {};
    if (options.publishableKey) headers.apikey = options.publishableKey;
    this.http = new HttpTransport({
      baseUrl: options.baseUrl,
      token: options.token,
      fetchImpl: options.fetchImpl,
      defaultHeaders: headers,
    });
  }

  /** Set the end-user JWT (sign-in) or secret key (service actor). */
  setToken(token: string | undefined): void {
    this.http.setToken(token);
  }

  async list<T = Record<string, unknown>>(table: string, options: ListOptions = {}): Promise<T[]> {
    const body = await this.http.request<{ data: T[] }>(`/rest/v1/${encodeURIComponent(table)}`, {
      query: {
        select: options.select,
        order: options.order,
        limit: options.limit,
        offset: options.offset,
        ...options.filters,
      },
    });
    return body.data;
  }

  async get<T = Record<string, unknown>>(table: string, id: string): Promise<T | null> {
    const body = await this.http.request<{ data: T | null }>(
      `/rest/v1/${encodeURIComponent(table)}/${encodeURIComponent(id)}`,
    );
    return body.data;
  }

  async insert<T = Record<string, unknown>>(table: string, values: Record<string, unknown>): Promise<T> {
    const body = await this.http.request<{ data: T }>(`/rest/v1/${encodeURIComponent(table)}`, {
      method: 'POST',
      body: values,
    });
    return body.data;
  }

  async update<T = Record<string, unknown>>(
    table: string,
    id: string,
    values: Record<string, unknown>,
  ): Promise<T> {
    const body = await this.http.request<{ data: T }>(
      `/rest/v1/${encodeURIComponent(table)}/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: values },
    );
    return body.data;
  }

  async remove<T = Record<string, unknown>>(table: string, id: string): Promise<T> {
    const body = await this.http.request<{ data: T }>(
      `/rest/v1/${encodeURIComponent(table)}/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
    return body.data;
  }

  /** Call a public function granted EXECUTE to the api role. */
  async rpc<T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const body = await this.http.request<{ data: T }>(`/rest/v1/rpc/${encodeURIComponent(name)}`, {
      method: 'POST',
      body: args,
    });
    return body.data;
  }

  /** The project's generated OpenAPI 3.1 document (live schema). */
  openapi(): Promise<Record<string, unknown>> {
    return this.http.request('/rest/v1/openapi.json');
  }

  // ---- End-user auth -------------------------------------------------------

  /**
   * Creates an end user. Autoconfirm on (the default): the body is a session.
   * Autoconfirm off: the body is `{ user, confirmationRequired: true }` with no
   * accessToken or refreshToken. Confirm via POST /auth/v1/verify, then sign in.
   */
  async signUp(input: { email: string; password: string; data?: Record<string, unknown>; redirectTo?: string }): Promise<unknown> {
    return this.http.request('/auth/v1/signup', { method: 'POST', body: input });
  }

  async signIn(input: { email: string; password: string; totpCode?: string }): Promise<{
    accessToken?: string;
    refreshToken?: string;
    expiresIn?: number;
    mfaRequired?: boolean;
    challengeToken?: string;
  }> {
    return this.http.request('/auth/v1/token', {
      method: 'POST',
      query: { grant_type: 'password' },
      body: input,
    });
  }

  async refreshSession(refreshToken: string): Promise<{ accessToken: string; refreshToken: string }> {
    return this.http.request('/auth/v1/token', {
      method: 'POST',
      query: { grant_type: 'refresh_token' },
      body: { refreshToken },
    });
  }

  // ---- Messaging (secret key ONLY — server-side) ----------------------------
  // Publishable keys and end-user JWTs are rejected with 403
  // service_key_required. Every accepted recipient counts against the
  // organization's custom email quota (reserved at enqueue, finalized on
  // delivery). Without a configured SMTP provider the restricted testing
  // provider applies: verified project team members only.

  async sendEmail(input: SendEmailInput): Promise<SendEmailResult> {
    return this.http.request('/messaging/v1/email/send', { method: 'POST', body: input });
  }

  async getMessage(id: string): Promise<EmailMessage> {
    return this.http.request(`/messaging/v1/messages/${encodeURIComponent(id)}`);
  }

  async listMessages(
    options: { status?: EmailMessage['status']; limit?: number; offset?: number } = {},
  ): Promise<{ messages: EmailMessage[]; total: number }> {
    return this.http.request('/messaging/v1/messages', {
      query: { status: options.status, limit: options.limit, offset: options.offset },
    });
  }

  /** Thin alias namespace: client.messaging.email.send(...) === client.sendEmail(...). */
  get messaging(): {
    email: {
      send: (input: SendEmailInput) => Promise<SendEmailResult>;
      get: (id: string) => Promise<EmailMessage>;
      list: (options?: { status?: EmailMessage['status']; limit?: number; offset?: number }) => Promise<{ messages: EmailMessage[]; total: number }>;
    };
    send: (input: SendEmailInput) => Promise<SendEmailResult>;
    getMessage: (id: string) => Promise<EmailMessage>;
    listMessages: (options?: { status?: EmailMessage['status']; limit?: number; offset?: number }) => Promise<{ messages: EmailMessage[]; total: number }>;
  } {
    return {
      email: {
        send: (input) => this.sendEmail(input),
        get: (id) => this.getMessage(id),
        list: (options) => this.listMessages(options),
      },
      send: (input) => this.sendEmail(input),
      getMessage: (id) => this.getMessage(id),
      listMessages: (options) => this.listMessages(options),
    };
  }
}
