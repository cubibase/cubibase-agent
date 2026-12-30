---
name: cubibase
description: Set up and operate a CubiBase backend (PostgreSQL database, auth, REST/RPC data API, storage, functions, messaging/email) for the user's project. Use when the user wants a backend, database, auth, transactional email, or asks to use CubiBase.
license: MIT
compatibility: Requires network access to cubibase.com and api.cubibase.com. Node.js 20+ for the MCP/CLI packages; any HTTP client works.
metadata:
  author: cubibase
  version: "1.6"
  homepage: https://cubibase.com
---

# CubiBase skill

CubiBase is a PostgreSQL backend platform: every project gets an isolated PostgreSQL database, end-user authentication, a REST/RPC Data API, object storage, TypeScript/JavaScript functions, and messaging (transactional email with your own SMTP provider). This skill lets you set it up and operate it for the user.

- Site and docs: https://cubibase.com/docs (Markdown mirrors at `{path}.md`; full content: https://cubibase.com/llms-full.txt)
- Console (human UI): https://console.cubibase.com
- Control API: https://api.cubibase.com — OpenAPI 3.1 at https://api.cubibase.com/v1/openapi.json
- Data API per project: https://{slug}.api.cubibase.com — live OpenAPI at /rest/v1/openapi.json
- Packages (MIT): https://github.com/cubibase/cubibase-agent — `@cubibasehq/mcp`, `@cubibasehq/cli`, `@cubibasehq/client`

## Agent resources

- MCP server manifest: <https://cubibase.com/.well-known/mcp/server.json>
- Protected resource metadata (scopes: read, write, admin): <https://cubibase.com/.well-known/oauth-protected-resource>
- AI catalog: <https://cubibase.com/.well-known/ai-catalog.json>

## Step 1 — Read the user's project and propose a shape

Before creating anything, look at the user's repo or described app and propose:
- a project slug (lowercase, hyphens),
- the tables and columns the app needs (types: uuid, text, varchar, integer, bigint, smallint, numeric, boolean, timestamptz, timestamp, date, jsonb, enum, and arrays; see `references/api.md` for all),
- which column holds the end-user id for row-level security (usually `user_id`),
- which operations each table should expose (select/insert/update/delete).

State your reasoning and let the user confirm or adjust. Do not create resources before the user agrees.

## Step 2 — Account and token (user does this once)

The user needs a CubiBase account and a personal access token:
1. Register at https://console.cubibase.com/register (free plan: 1 project, 500 MB database, 50,000 monthly active users shared across the organization).
2. Console → Account → Access tokens → Create token. Scope `write` for setup (use `read` for inspection-only; `admin` only if deletion is needed). Optionally restrict to one project.
3. The `cb_pat_…` value is shown once. Have the user export it: `export CUBIBASE_TOKEN=cb_pat_…`

You cannot complete registration or token creation for the user — hand them these two links and wait.

## Step 3 — Act

Prefer whichever surface fits the session:

**MCP** (if the host supports it): configure `npx -y @cubibasehq/mcp` with env `CUBIBASE_TOKEN` (and optional `CUBIBASE_SERVICE_KEY` for Data API and messaging send/read tools). 99 tools cover projects, full schema (schemas, tables, columns, keys, policies, triggers, indexes, types, views), rows, CSV import, read-only SQL, storage (buckets, `cubibase_upload_file`, `cubibase_move_object`, signed links), functions (create, deploy, secrets, triggers, test, execution logs), messaging (SMTP provider, branding, email templates, `cubibase_send_email`, message status), keys, logs, usage, `cubibase_additional_usage` (read-only overage settings/costs/invoice preview), `cubibase_list_notifications` (account notification center), and `cubibase_search_docs` (offline documentation search). Safety: `CUBIBASE_READ_ONLY=1` hides all mutating tools; `CUBIBASE_FEATURES=database,storage` narrows the tool groups.

**CLI** (shell):
```bash
npx -y @cubibasehq/cli projects create --name "My App" --slug my-app
npx -y @cubibasehq/cli tables create <projectId> --name notes \
  --columns '[{"name":"id","type":"uuid","primaryKey":true,"default":"gen_random_uuid()"},{"name":"user_id","type":"text"},{"name":"body","type":"text"}]' \
  --rls-user-column user_id
npx -y @cubibasehq/cli exposure <projectId> notes --select true --insert true --update true --delete true
npx -y @cubibasehq/cli rows list <projectId> notes --limit 10
npx -y @cubibasehq/cli sql <projectId> 'select count(*) from notes'
npx -y @cubibasehq/cli storage create-bucket <projectId> --name avatars --public true
npx -y @cubibasehq/cli storage upload <projectId> --bucket avatars --path u1.png --file ./u1.png
npx -y @cubibasehq/cli storage mv <projectId> <objectId> --to <userId>/u1.png
npx -y @cubibasehq/cli functions create <projectId> --name hello --file ./hello.ts
npx -y @cubibasehq/cli functions deploy <projectId> hello
npx -y @cubibasehq/cli messaging template-create <projectId> --key welcome_note --name Welcome --subject 'Welcome {{name}}' --text 'Hi {{name}}, thanks for joining!'
CUBIBASE_SERVICE_KEY=cb_sec_… npx -y @cubibasehq/cli messaging send <projectId> --to user@example.com --template welcome_note --variables '{"name":"Ada"}'
```

**HTTPS** (any environment): `Authorization: Bearer $CUBIBASE_TOKEN` on api.cubibase.com; the OpenAPI document lists every operation with a stable operationId.

Typical setup order: create project → wait for provisioning (poll GET /v1/projects/{id}/provisioning until active) → create tables → set exposure → verify with a read.

## Bring existing data

**A whole PostgreSQL database** (tables, keys, indexes, enum types and rows, in `public` and custom schemas). The CLI has to run on a computer that reaches the source database:

```bash
export SOURCE_DATABASE_URL='postgresql://…'   # the user sets this; a read-only user is enough
npx -y @cubibasehq/cli import check <projectId>   # what is copied, converted, or left out; changes nothing
npx -y @cubibasehq/cli import run <projectId>     # everything, or nothing at all
```

- Never ask for the connection string in chat, and never print it. It stays on that computer: CubiBase receives table definitions and rows, not the password.
- Show the `check` report to the user before `run`. Not copied: functions, triggers, views, policies, roles, extensions. Recreate those afterwards.
- New tables are private: no Data API exposure, and no policies for app users. Add policies, then exposure.
- The Data API serves `public` only. Use `--map old=public` for a schema the app must reach over HTTP.
- An existing table is never changed by `import run`.

**One CSV file** (UTF-8, header line first), into a new table or an existing one:

```bash
npx -y @cubibasehq/cli import csv <projectId> --file customers.csv --create customers --check   # detected columns, no change
npx -y @cubibasehq/cli import csv <projectId> --file customers.csv --create customers
npx -y @cubibasehq/cli import csv <projectId> --file more.csv --table customers --map "E-mail=email" --skip "Notes"
```

MCP: `cubibase_import_csv` takes the CSV text (up to about 1 MB). Full guide: https://cubibase.com/docs/database/import.md

## Data access for the app itself

- The app sends `apikey: cb_pub_…` (publishable key, safe for clients) plus an end-user JWT from `/auth/v1/token?grant_type=password`.
- For trusted server/agent access, create a secret key (`cb_sec_…`) in Console → project → API keys. It acts as the service actor: `cubibase.role = 'service'`, empty user id, **RLS still applies**. Grant it access with an explicit policy, e.g. USING `cubibase.current_role() = 'service'`. Never put a secret key in client code.
- End-user auth: POST /auth/v1/signup, POST /auth/v1/token (password, refresh_token, mfa, otp grants), GET /auth/v1/user. Refresh tokens rotate on every use. Signup returns a session only while email autoconfirm is on. Follow the next section before writing a client.

## File access in Storage

End users reach only their own files, in every bucket, with no setup. A file is theirs when they uploaded it with their JWT, or when its path starts with their user id: `{user_id}/…`.

| | Private bucket | Public bucket |
| --- | --- | --- |
| Read, list | Own files only (others return 404) | Everyone, without signing in |
| Upload to a free path | Signed-in users | Signed-in users |
| Overwrite, delete | Own files only | Own files only |
| Move | Never with a user JWT | Never with a user JWT |
| Manage buckets | Never with a user JWT | Never with a user JWT |

The secret key, Functions, Console, CLI, and MCP reach every file in the project.

When you build an app:

- Put user files in a **private** bucket at `{user_id}/<file>`, uploaded from the client with the user's JWT. Nobody else can add files to that folder. The id must be the first path segment, and the folder needs no creation step.
- Use a public bucket only for files anyone may see, such as avatars (`{user_id}/avatar.png`) or site images. A `{user_id}/` folder in a public bucket is still public.
- Files you upload with the CLI, MCP, or a secret key have no end-user owner. In a private bucket, a user sees them only inside their own `{user_id}/` folder.
- `ctx.storage` in Functions reaches every file, whoever called the function. Build paths from `request.auth.userId`, never from request input.
- Teams, admins, or shared files: check the membership in your own tables on the server, then return a signed link created with the secret key (`POST /storage/v1/objects/{id}/sign`).
- Do not write RLS policies or triggers on the `storage` schema. It is platform-managed and refuses them. Its tables are read-only for your SQL and database functions: INSERT, UPDATE, and DELETE fail with `permission denied`.

### Move a file

A move changes the path inside the same bucket. A file moved into `{user_id}/…` then belongs to that user, and the previous owner loses access. Anywhere else the owner stays. Nothing is copied, the object id stays, and no quota is used. Never download and upload a file again just to change its path or owner.

- From your server: `POST /storage/v1/objects/{id}/move` `{"path": "<new path>"}` with the secret key, or `ctx.storage.from(bucket).move(path, toPath)` in a Function.
- For the developer: `cubibase_move_object`, or `storage mv <projectId> <objectId> --to <path>`.
- Together with your own rows, in one transaction: `PERFORM storage.move_object('<bucket>', '<from path>', '<to path>');` in a SECURITY DEFINER database function. It can move every file and does not check the caller, so your function must. Build both paths from trusted ids (the caller and row ids), never from an argument or a column users can edit. Inside a SECURITY DEFINER function the caller is `current_setting('cubibase.user_id', true)`; `cubibase.current_user_id()` is refused there, and the tables it touches need a policy for the `owner` role.
- A taken path returns 409 `storage_object_exists`. To replace it, delete that file first. There is no move between buckets: upload to the other bucket, then delete the original.
- Storage triggers receive `storage.object.updated` with `previousPath`.

Verify with two test users: upload as the first, request the file as the second, and expect 404. Full guide: https://cubibase.com/docs/storage/access.md

## Run code when a user signs up (triggers on auth tables)

To react to end-user changes, such as creating a `profiles` row for every signup, attach a PostgreSQL trigger to a CubiBase Auth table (`auth.users`, `auth.identities`, …). The rules:

- The trigger must be **AFTER**. BEFORE triggers and constraint triggers are refused on auth tables.
- The trigger function lives in `public`, returns `trigger`, and must be **SECURITY DEFINER**. The auth service performs the write, so the function has to run as the table owner.
- Tables are created with RLS forced, so the owner is checked as well. Every table the function writes needs a policy for the **`owner`** role.
- The trigger runs inside the auth write, so if the function fails, the signup fails. Keep it small. `ON CONFLICT` also needs a SELECT policy for `owner`.

Steps (CLI shown; MCP takes the same fields: `security`, `roles`, `schema`):

```bash
npx -y @cubibasehq/cli tables create <projectId> --name profiles \
  --columns '[{"name":"id","type":"uuid","primaryKey":true},{"name":"email","type":"text","nullable":true}]'
npx -y @cubibasehq/cli rpc create <projectId> --name handle_new_user --return-type trigger --language plpgsql --security DEFINER \
  --body 'BEGIN INSERT INTO public.profiles (id, email) VALUES (NEW.id, NEW.email); RETURN NULL; END;'
npx -y @cubibasehq/cli policies create <projectId> --table profiles --name profiles_insert_from_auth --command INSERT --roles owner --with-check 'true'
npx -y @cubibasehq/cli triggers create <projectId> --schema auth --table users --name on_auth_user_created --events INSERT --timing AFTER --function handle_new_user
```

Verify with a test signup (`POST /auth/v1/signup`), then `rows list <projectId> profiles`. Enable/disable/drop take the schema too: `triggers drop <projectId> users on_auth_user_created --schema auth`. vault, logs, cubibase and storage tables do not accept triggers.

## End-user email confirmation (autoconfirm off)

Email autoconfirm is on by default (Console → Authentication → Providers). Signup then returns a session: `user`, `accessToken`, `refreshToken`, `tokenType: "Bearer"`, `expiresIn`. Also handle the confirmation shape below. A client that always requires `accessToken` and `refreshToken` on a 201 breaks as soon as autoconfirm is turned off.

When autoconfirm is off:

1. `POST /auth/v1/signup` with `{ email, password, data?, redirectTo? }` still returns **201**. The body is `{ user, confirmationRequired: true }`. `user.emailVerifiedAt` is null. `accessToken` and `refreshToken` are absent. Show a "check your email" screen. Do not save a session and do not open the signed-in app.
2. Send `redirectTo` only when it is on the project's redirect allowlist (Auth → Providers, the same list as OAuth). The email button opens `{redirectTo}?type=signup&token=…`. Read those query params and `POST /auth/v1/verify` with `{ token, type: "signup" }`.
3. Omit `redirectTo` and the button opens `GET https://{slug}.api.cubibase.com/auth/v1/verify?type=signup&token=…`.
   - The project has an allowlisted redirect: that GET responds **302** to the first allowlisted URL with the same `token` and `type`. The token stays unused, because mail scanners prefetch links. The app POSTs it to `/auth/v1/verify`.
   - The project has no allowlisted redirect: that GET confirms the address and returns `{ verified: true, email }`.
4. `POST /auth/v1/verify` returns `{ verified: true, email }` and no tokens. After either confirm path, call `POST /auth/v1/token?grant_type=password` and store that session.
5. Password sign-in before confirmation returns **403** `email_not_confirmed`. Stay on the confirm screen.
6. Resend with `POST /auth/v1/resend` `{ email, redirectTo? }`. The response is `{ sent: true }` for unknown addresses too. **429** `email_cooldown` means wait (`details.retryAfterSeconds`, default 60). **429** `email_rate_limited` means the address, project, or IP cap was hit. **400** `autoconfirm_enabled` means this project still autoconfirms — do not call resend.
7. Signing up again with the same email returns **409** `user_exists`. Sign in. `email_not_confirmed` means the account is still waiting on the link — offer resend.
8. Converting an anonymous user with `PATCH /auth/v1/user` `{ email, password }` while autoconfirm is off keeps the current anonymous session and sends the confirmation email. Password sign-in stays blocked until the address is confirmed.
9. Verify SMTP (Console → Messaging → SMTP, status `active`) before real users sign up. Until SMTP is verified, auth email is delivered only to verified project team members.
10. One email address is one account, whatever the way in. Google or Apple with an email that already has an account signs in to that account (same user id, the password stays). If nobody ever confirmed that account's email, its old password, sessions, and MFA factors are removed first. With an anonymous user's bearer token the same case returns **409** `user_exists`, or `identity_exists` when the Google or Apple account is linked elsewhere: the anonymous user is unchanged, so repeat the request without the token to open the existing account. Turn email confirmation on before offering Google or Apple. With Apple, someone who hides their email gets a separate account, and linking a hidden email to a user who has another one returns **409** `email_mismatch`. iOS apps post `{ provider: "apple", idToken, nonce, fullName, authorizationCode }` to `/auth/v1/token?grant_type=id_token`: send `fullName` and `authorizationCode` on the first sign-in, because Apple gives the name once and the code is what lets CubiBase disconnect the app from the person's Apple ID when the user is deleted. Setup: https://cubibase.com/docs/auth/apple

The same lane covers password recovery (`POST /auth/v1/recover`, then `POST /auth/v1/reset-password` `{ token, password }`, link `type=recovery`), email OTP (`POST /auth/v1/otp`, then `grant_type=otp` with `{ email, token }` the 6-digit code), and email change (`PATCH /auth/v1/user` with a new email, link `type=email_change`, plus a notice to the old address). Confirming a link never signs the user in by itself.

## Messaging (transactional email)

- Send custom email server-side only: POST `/messaging/v1/email/send` on the project API host with the **secret key** (`cb_sec_…`); publishable keys and end-user JWTs get `403 service_key_required`. Functions use `ctx.messaging.email.send(...)` (same guards). GET `/messaging/v1/messages/{id}` and `/messaging/v1/messages` report delivery (`queued → processing → accepted | failed | unknown | cancelled`).
- Body: `{ to, cc?, bcc?, subject, text, html? }` or `{ to, template: '<key>', variables: {...} }` plus optional `idempotencyKey` (replays return the original message, never re-send or re-charge). To/CC/BCC are normalized + deduped; every accepted recipient counts against the organization's custom email quota. Raw HTML is rejected — content is HTML-escaped automatically.
- Storage attachments: add `attachments: [{ bucket, path, filename? }]` referencing objects already in the project's Storage (upload first via `cubibase_upload_file` / `storage upload`). CubiBase reads the bytes server-side at delivery — never send inline file bytes. Limits: 5 files, 10 MB each, 20 MB total; missing objects reject the send with `attachment_not_found`. Attachments require a configured SMTP provider. CLI: `messaging send … --attach documents/invoices/2026-11.pdf=invoice.pdf` (repeatable). Message reads and Console history show attachment metadata (`bucket`, `path`, `filename`, `contentType`, `sizeBytes`) while the payload is retained; accepted jobs report `attachments: null`. Console test-sends accept the same references.
- Templates: manage in Console → project → Messaging, or via CLI/MCP/control API (`/v1/projects/{id}/messaging/templates`). Logic-less `{{variable}}` interpolation only — no loops, conditionals, code, or file/network access. Authentication system templates (confirm/reset/OTP/…) are protected: branding-only, never editable or invocable, never counted against quotas.
- SMTP: configure your own provider in Console → project → Messaging → SMTP (all plans incl. Free; you pay your provider directly). Credentials are write-only. Without SMTP, the restricted testing provider sends **only to verified project team members** (daily cap) — configure SMTP before emailing your users.
- Authentication emails are included with Authentication: they never consume the custom email quota, and auth keeps working when custom sending is suspended or over quota.

## Errors and retries

Every error is JSON: `{"error":{"code","message","requestId"}}`. Branch on `code`:
- `401 invalid_token` / `missing_api_key` → fix credentials, do not retry blindly.
- `403 insufficient_scope` → the token needs a higher scope; ask the user.
- `429 rate_limited` → read the `Retry-After` header (seconds), wait, retry once.
- `402 quota_exceeded` → plan limit reached; reads still work. Tell the user; do not try to bypass. Paid orgs may enable additional usage (metered overages) in Console → Billing → Additional Usage — only with the user's explicit instruction.
- `402 spending_limit_reached` → the org enabled additional usage and hit its monthly spending limit. Included quotas still work. Tell the user; they can raise the limit, reduce usage, or wait for the reset — never raise it yourself without instruction.

Full credential types, endpoints, and error codes: [references/api.md](references/api.md).

## Pricing

Start on Free unless the user clearly exceeds it. V4.5 catalog (V4.4 plan prices and quotas unchanged): every plan includes exactly one project — Free $0 (1 project; additional projects not available, upgrade required), Pro $25/month (1 included project), Business $99/month (1 included project); additional projects $9/month each on Pro and Business. Monthly price on paid plans = base price + max(0, total projects − 1) × $9; the subscription quantity follows the actual project count with Stripe prorations on create/delete. Database storage is per project (500 MB Free, 10 GB paid); all other consumption quotas are shared across the organization and do not grow with additional projects. Total bandwidth (15/500/750 GB per month) covers API responses and file delivery combined; API bandwidth (5/25/100 GB) is a sublimit of it — exhausting the API sublimit never blocks remaining file bandwidth. Switching between Pro and Business preserves the project count and charges.

V4.5 additional usage: Pro and Business can explicitly enable optional metered overages in Console → Billing → Additional Usage (owner/billing admin only). Disabled by default; Free is never eligible; nothing is auto-billed until the customer accepts the rates and sets a monthly spending limit ($5/$10/$25/$50/$100/custom/no-limit with confirmation). Rates (all approved production pricing): PostgreSQL storage $0.20/GB-month, file storage $0.03/GB-month, file bandwidth $0.03/GB, API bandwidth $0.09/GB, API requests $3/M, CDN requests $4/M, auth $0.50/1,000 extra MAU, function invocations $1/M, function compute $3/100K GB-s. Storage bills time-weighted excess; API and CDN request quotas are independent; at the spending limit new billable consumption returns 402 spending_limit_reached while included quotas keep working. Never enable overages or raise spending limits without the user's explicit instruction.

Full plans, quotas, and prices: [references/pricing.md](references/pricing.md) or https://cubibase.com/pricing.md. Self-serve Stripe checkout in the Console (Billing); project-count changes show a Stripe invoice preview before confirmation. Never invent prices or quotas.

## Rules

- Never invent prices, quotas, or features — quote this file or fetch the pricing/docs pages.
- Never ask the user to paste secrets into chat logs; environment variables or a secret manager only.
- Destructive operations (project deletion) require the user's explicit confirmation and an admin-scope token.
- Support: support@cubibase.com.
