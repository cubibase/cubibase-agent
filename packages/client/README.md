# @cubibasehq/client

Typed TypeScript client for the [CubiBase](https://cubibase.com) Control API and project Data API. Zero dependencies beyond `fetch` (Node 20+).

```bash
npm install @cubibasehq/client
```

```ts
import { ControlClient, DataClient, CubiBaseError } from '@cubibasehq/client';

const control = new ControlClient({ token: process.env.CUBIBASE_TOKEN });
const { projects } = await control.listProjects();

const data = new DataClient({
  baseUrl: 'https://my-app.api.cubibase.com',
  publishableKey: 'cb_pub_...',
  token: 'cb_sec_...', // service actor; RLS applies
});
const notes = await data.list('notes', { filters: { status: 'eq.active' }, limit: 10 });
const total = await data.rpc<number>('count_notes');

try {
  await control.runSql(projects[0].id, 'delete from notes');
} catch (err) {
  if (err instanceof CubiBaseError && err.retryable) {
    // wait err.retryAfterSeconds, then retry
  }
}
```

Every non-2xx response throws `CubiBaseError` with `status`, `code` (stable machine identifier), `requestId`, and `retryAfterSeconds`.

## ControlClient surface

- **Projects**: `listProjects`, `getProject`, `createProject`, `updateProject`, `deleteProject`, `provisioning`
- **Schema**: `listTables`, `createTable`, `addColumn`, `dropColumn`, `setExposure`, `listPolicies`, `createPolicy`, `dropPolicy`
- **Database objects**: `listDbTriggers`/`createDbTrigger`/`setDbTriggerEnabled`/`dropDbTrigger`, `listIndexes`/`createIndex`/`dropIndex`, `listTypes`/`createEnumType`/`createCompositeType`/`addTypeLabel`/`renameTypeLabel`/`dropType`, `listViews`/`createView`/`setViewApiAccess`/`refreshView`/`dropView`
- **Rows & SQL** (console-grade sql role): `listRows`, `insertRow`, `updateRow`, `deleteRow`, `runSql` (read-only), `createSqlFunction`, `dropSqlFunction`
- **Storage**: `listBuckets`/`createBucket`/`updateBucket`/`deleteBucket`, `listObjects`, `deleteObject`, `createUpload` (presigned S3 POST), `completeUpload`, `signObjectUrl`, `storageUsage`, and `uploadFile` — end-to-end upload (reserve → S3 POST → complete) for `Uint8Array`/string content
- **Functions**: `listFunctions`/`getFunction`/`createFunction`/`updateFunction`/`deleteFunction`, `deployFunction`/`listDeployments`/`activateDeployment`, `setFunctionSecret`/`deleteFunctionSecret`, `createFunctionTrigger`/`updateFunctionTrigger`/`deleteFunctionTrigger`, `testFunction`, `functionExecutions`/`functionExecution`, `functionTemplates`, `functionsUsage`
- **Platform**: `listApiKeys`/`createApiKey`/`revokeApiKey`, `requestLogs`, `auditLogs`, `usage`, `listAccessTokens`/`createAccessToken`/`revokeAccessToken`, `me`
- **Messaging management**: `messagingSmtp`/`saveMessagingSmtp`/`verifyMessagingSmtp`/`sendMessagingTestEmail`/`deleteMessagingSmtp` (credentials write-only), `messagingBranding`/`saveMessagingBranding`/`deleteMessagingBranding`/`previewMessagingBranding`, `listMessagingSystemTemplates`/`previewMessagingSystemTemplate` (protected auth templates), `listEmailTemplates`/`getEmailTemplate`/`createEmailTemplate`/`updateEmailTemplate`/`deleteEmailTemplate`/`duplicateEmailTemplate`/`previewEmailTemplate`/`testEmailTemplate`/`previewEmailTemplateDraft`
- **Notifications**: `listNotifications`, `notificationsUnreadCount`, `markNotificationRead`, `markAllNotificationsRead`, `notificationPreferences`, `updateNotificationPreference`

## DataClient messaging (secret key only)

```ts
const data = new DataClient({ baseUrl: 'https://my-app.api.cubibase.com', token: 'cb_sec_...' });
const sent = await data.sendEmail({
  to: ['ada@example.com'],
  template: 'welcome_note',
  variables: { name: 'Ada' },
  idempotencyKey: 'welcome-ada-1',
});
// or: data.messaging.email.send(...) — thin alias namespace
const message = await data.getMessage(sent.id);   // poll until accepted/failed
const { messages } = await data.listMessages({ status: 'failed', limit: 20 });

// Storage attachments: upload the file first (control client), then reference it.
await control.uploadFile(projectId, { bucket: 'documents', path: 'invoices/2026-11.pdf', content: pdfBytes, mimeType: 'application/pdf' });
await data.sendEmail({
  to: 'ada@example.com',
  subject: 'Your invoice',
  text: 'Please find your invoice attached.',
  attachments: [{ bucket: 'documents', path: 'invoices/2026-11.pdf', filename: 'invoice.pdf' }],
});
```

Attachments are Storage references, never inline bytes: CubiBase reads the object server-side at delivery. Limits: 5 files, 10 MB each, 20 MB combined; objects must exist and be ready in the same project. Sending attachments requires a configured SMTP provider (the restricted testing provider cannot carry them).

Publishable keys and end-user JWTs are rejected (`403 service_key_required`). Without a configured SMTP provider, recipients must be verified project team members (restricted testing provider). Each accepted recipient counts against the organization's custom email quota; Authentication emails are separate and included.

MIT © CubiBase
