# CubiBase API reference (quick)

Canonical, always-current sources:
- Control API OpenAPI 3.1: https://api.cubibase.com/v1/openapi.json (operationIds, typed errors, rate limits)
- Per-project Data API OpenAPI: https://{slug}.api.cubibase.com/rest/v1/openapi.json (requires the project `apikey` header)
- Docs as markdown: https://cubibase.com/docs/{page}.md · everything: https://cubibase.com/llms-full.txt

## Authentication surfaces

| Credential | Prefix | Where | Acts as |
| --- | --- | --- | --- |
| Personal access token | `cb_pat_` | Console → Account → Access tokens | The developer (Control API). Scopes: read < write < admin; optional project restriction and expiry |
| Publishable key | `cb_pub_` | Console → project → API keys | Anonymous end-user access (Data API); RLS enforced; safe in client code |
| Secret key | `cb_sec_` | Console → project → API keys | Service actor (`cubibase.role = 'service'`); RLS still applies; server-side only |
| End-user JWT | eyJ… | POST /auth/v1/token | The signed-in end user; RLS uses the JWT subject |

## Control API (api.cubibase.com)

`Authorization: Bearer $CUBIBASE_TOKEN`. Key operations (see OpenAPI for all):
- Projects: listProjects, createProject, getProject, updateProject, getProvisioning, deleteProject
- Schema: listTables, createSchema, createTable, addColumn, dropColumn, setExposure, listPolicies, createPolicy (roles `api` | `sql` | `owner`; `owner` = the table owner that SECURITY DEFINER functions run as), dropPolicy, createSqlFunction (`security: INVOKER|DEFINER`, `replace`), dropSqlFunction
- Column fields: `name`, `type` (uuid, text, varchar, char, smallint, integer, bigint, numeric, real, double, boolean, date, time, timestamp, timestamptz, interval, json, jsonb, bytea, inet, enum), `length`, `precision`, `scale`, `enum: {schema?, name}`, `array`, `nullable` (default false), `primaryKey`, `identity` (auto-increment), `default` (`gen_random_uuid()`, `now()`, `true`, `false`, or a literal as `{"value": 0}`)
- Table fields: `schema` (`public` default, or your own), `columns`, `primaryKey: [..]` (composite), `unique: [{columns}]`, `foreignKeys: [{columns, references: {schema?, table, columns}, onDelete?, onUpdate?}]` (no_action | restrict | cascade | set_null | set_default), `indexes`, `rlsUserColumn`. Columns, indexes and types take `?schema=` for a custom schema
- Imports: listImports, checkImport, createImport, createImportUploads, startImport, getImport, cancelImport. Prefer the CLI (`import check|run|csv|list|status|cancel`): it exports, uploads, and verifies the files. Errors: **503** `imports_disabled`, **400** `import_invalid` (`details.problems`), **409** `import_in_progress`
- Database objects: db-triggers (list/create/enable/drop; create takes `schema`: `public` default, a custom schema, or `auth`; on auth tables AFTER only with a SECURITY DEFINER function; enable/drop take `?schema=`), indexes (list/create/drop), types (enum/composite/labels), views (list/create/refresh/api-access/drop)
- Data tools: listRows, insertRow, updateRow, deleteRow, runSql (read-only)
- Storage: buckets CRUD, objects list/delete/move, uploads (presigned S3 POST + complete), sign (public/signed download URL), usage
- Functions: CRUD, deployments (create/list/activate), secrets (set/delete), triggers (http/database/storage/schedule), test invocation, executions, templates, usage. Every function representation carries top-level `deploymentStatus` (`ready` | `not_deployed` — the active deployment) and `latestDeployment` (newest attempt, including failures); full history in `deployments`
- Messaging (per project, `/v1/projects/{id}/messaging/…`): smtp (get/save/verify/test-email/delete; credentials write-only), branding (get/save/delete/preview), system-templates (protected auth templates, read-only + preview), templates (custom email templates: list/create/get/update/delete/duplicate/preview/test-email; logic-less `{{variables}}`, raw HTML rejected)
- Notifications: `/v1/notifications` list/unread-count/read/read-all, preferences get + per-category email/inapp toggles; public `/public/v1/status` and `/public/v1/service-notices` (no auth)
- Observability: requestLogs, auditLogs, usage, api-keys (list/create/revoke)
- Billing (read-only): catalog (public pricing incl. additionalUsage rates), overage/settings, overage/usage, overage/invoice-preview. Activation and spending-limit changes are owner-only financial consent actions in the Console (Billing → Additional Usage), not agent operations
- Tokens: listTokens, createToken, revokeToken

All of the above are wrapped by `@cubibasehq/client` (typed methods), `@cubibasehq/mcp` (99 tools; `CUBIBASE_READ_ONLY=1`, `CUBIBASE_FEATURES` groups), and `@cubibasehq/cli` (`import`, `schemas`, `storage`, `functions`, `triggers`, `indexes`, `types`, `views`, `policies`, `messaging`, `notifications` commands).

## Data API ({slug}.api.cubibase.com)

Headers: `apikey: cb_pub_…` (or `cb_sec_…`) + `Authorization: Bearer <user JWT>` when acting as a user.
- REST: GET/POST/PATCH/DELETE `/rest/v1/{table}` — filters `col=op.value` (eq, neq, gt, gte, lt, lte, like, ilike, is, in, cs, cd, ov, match, imatch, fts, plfts, phfts, wfts; `not.` prefix negates; `in` takes a list `col=in.(a,b)`), boolean trees `or=(col.op.val,...)` / `and=(...)` (nestable, `not.or(...)`), `order=col.asc`, `limit`, `offset`, `select`
- RPC: POST `/rest/v1/rpc/{function}`. `RAISE EXCEPTION 'message'` in the function returns **400** `raised_exception` with that message, and `details.detail` / `details.hint` when the function sets them
- Auth: POST `/auth/v1/signup`, POST `/auth/v1/token?grant_type=password|refresh_token|mfa|otp|id_token`, POST `/auth/v1/verify`, POST `/auth/v1/resend`, POST `/auth/v1/recover`, POST `/auth/v1/reset-password`, GET `/auth/v1/user`. Email autoconfirm is on by default and signup returns a session (`accessToken`, `refreshToken`). With autoconfirm off, signup returns **201** `{ user, confirmationRequired: true }` and no tokens. Confirm with POST `/auth/v1/verify` `{ token, type: "signup"|"recovery"|"email_change" }`, which returns `{ verified: true, email }` and no session, then sign in with the password grant. Sign-in before that is **403** `email_not_confirmed`. Resend is POST `/auth/v1/resend` `{ email, redirectTo? }` → `{ sent: true }` (same shape for unknown addresses). The email button is `{redirectTo}?type=…&token=…` when `redirectTo` is allowlisted; otherwise `GET /auth/v1/verify?type=…&token=…` on the project host (302 to the first allowlisted redirect, or confirms in place when the allowlist is empty). Client steps: the skill section "End-user email confirmation".
- Storage: `/storage/v1/…` buckets, uploads, signed links. With a user JWT: read, list, sign, overwrite, and delete own files only (uploaded by the user, or under their `{user_id}/` folder); public buckets are readable by everyone; uploading to a free path is allowed in any bucket, except another user's `{user_id}/` folder. Bucket management needs `cb_sec_…`. Moving a file (`POST /storage/v1/objects/{id}/move` `{path}`, same bucket; a `{user_id}/` folder makes that user the owner) needs `cb_sec_…`. `cb_sec_…` reaches every file
- Functions: `/functions/{name}`
- Messaging (SECRET key `cb_sec_…` only — publishable keys and end-user JWTs get 403 `service_key_required`): POST `/messaging/v1/email/send` `{to, cc?, bcc?, subject, text, html?}` or `{to, template, variables}` + optional `attachments: [{bucket, path, filename?}]` (Storage object references; bytes read server-side at delivery; max 5 files, 10 MB each, 20 MB total; requires SMTP) + optional `idempotencyKey`; GET `/messaging/v1/messages` (status/limit/offset), GET `/messaging/v1/messages/{id}`. Returns 202 with a queued message id; delivery is asynchronous. Per-recipient custom email quota; without SMTP only verified project team members can receive mail.

## Error envelope

Every error: `{"error":{"code","message","requestId"}}` with HTTP status.
- 401 invalid_token / missing_api_key → fix credentials
- 403 STORAGE_OBJECT_ACCESS_DENIED → the file, path, or `{user_id}/` folder belongs to another end user. Upload under the caller's own `{user_id}/` folder
- 403 STORAGE_BUCKET_ACCESS_DENIED → buckets are managed with a secret key or the Console, not a user JWT
- 409 storage_object_exists → the path is taken. Upload: pass `overwrite: true`. Move: choose another path or delete that file first
- 404 STORAGE_OBJECT_NOT_FOUND → missing file, or a private file of another user
- 403 insufficient_scope → higher scope needed (ask the user)
- 403 project_paused → Free plan inactivity; resume in Console
- 429 rate_limited → wait `Retry-After` seconds, retry once
- 402 quota_exceeded → plan limit; reads still work; tell the user (paid orgs may opt in to metered additional usage in the Console — only with explicit user instruction)
- 402 spending_limit_reached → org enabled additional usage and hit its monthly spending limit; included quotas unaffected; the owner can raise the limit, reduce usage, or wait for reset
- 403 service_key_required → messaging called with a publishable key or end-user JWT; use the project secret key server-side
- 403 messaging_suspended → custom sending paused for the project (abuse protection); Authentication emails are unaffected; contact support
- 403 email_not_confirmed → autoconfirm is off and this address is unverified. Show the confirm screen and offer POST /auth/v1/resend. Do not parse the signup 201 as a session
- 400 autoconfirm_enabled → resend was called on a project that still autoconfirms emails
- 429 email_cooldown → wait details.retryAfterSeconds (default 60) before another auth email to that address
- 429 email_rate_limited → per-address, per-project, or per-IP auth email cap
- 409 user_exists → that email is already registered. Sign in; email_not_confirmed means the account is still unconfirmed
- 400 recipient_not_allowed → testing provider (no SMTP configured) only sends to verified project team members
- 400 missing_template_variable / html_not_allowed → provide all template variables; bodies must be plain text (HTML is escaped automatically)
