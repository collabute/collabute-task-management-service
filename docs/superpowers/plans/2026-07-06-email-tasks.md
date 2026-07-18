# Email Notifications — Tasks Phase Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Wire real email content for task-related events: assigned/created, status changed, commented on (net-new), plus a brand-new due-soon/overdue reminder cron (net-new — no cron infrastructure existed for this before this plan).

**Architecture:** Spans two repos. `collabute-gateway` (Tasks 1-2) adds 3 new `UserNotificationType` enum values (`TASK_COMMENTED`, `TASK_DUE_SOON`, `TASK_OVERDUE` — `TASK_CREATED`/`TASK_UPDATED`/`TASK_APPROVED` already exist from before this project) and ONE shared `TaskUpdateEmail` template registered for all 6 task-related types (they're structurally identical: title + description + a working external Linear/Jira URL + "View task" button — no share-link chicken-and-egg problem here, unlike meetings, since Linear/Jira issue URLs already work). `collabute-task-management-service` (Tasks 3-6) adds a net-new comment-notification call site and a net-new due-date reminder cron.

**Discovery (why this isn't purely additive):**
- Task assigned/created/status-changed **already** produce a correctly-shaped `TASK_CREATED`/`TASK_UPDATED` notification via a shared `createTicketUpdateNotification()` helper, with a genuinely working `actionUrl` (the Linear issue's own URL, or a constructed Jira browse URL) — no bug to fix here, unlike meetings' broken relative-path issue. These need gateway templates only.
- **Task commented on produces zero notifications today** — comment webhooks only cache the comment for AI context, never call the inbox client. Net-new call site, only on comment *creation* (not edit/delete, to avoid noise), sent to the same `installerUserId` target the existing create/update notifications use (see Non-Goals for why assignee-targeting is explicitly out of scope).
- **No due-date reminder cron exists at all** — `ExternalTasksService.getOverdueTasks()` already exists (used for an in-app dashboard query) but has no "already reminded" dedupe tracking and no per-task user resolution. A new migration adds two dedupe columns; new service methods resolve `assigneeExternalId → userId` via `providerUserMappings` (joined through `connectionId`, since that table has no direct `organizationId`); a new Inngest cron (this repo already has a working `serve()` endpoint, unlike gateway pre-Foundation-phase — no infrastructure fix needed) drives it hourly.
- **Test environment**: this repo's jest was found broken (`clearMocksOnScope is not a function`) but a clean `node_modules` reinstall fixed it — confirmed by running the full suite (51/55 tests pass; the 4 remaining failures are a separate, pre-existing, unrelated `@paralleldrive/cuid2` ESM-transform gap affecting 4 suggestion-related spec files not touched by this plan). Full TDD rigor applies to every task in this plan — do a fresh `pnpm install` in the worktree before starting.

## Global Constraints

- Test files MUST be named `*.spec.ts` (confirmed `testRegex: ".*\\.spec\\.ts$"` in both repos).
- **Deploy-ordering constraint**: gateway's `createNotificationSchema` Zod enum (`src/product/inbox/inbox.types.ts`) must accept `TASK_COMMENTED`/`TASK_DUE_SOON`/`TASK_OVERDUE` before task-management-service's new code sends them, or gateway's internal-create endpoint 400-rejects at runtime. Gateway Tasks 1-2 must ship first.
- **Second deploy-ordering constraint (discovered mid-implementation)**: `collabute-task-management-service` does not own its own database migrations — `db:generate`/`db:migrate`/`db:push` are hard-blocked there (`scripts/schema-owner-guard.ts`), since both repos share one physical Postgres database and gateway is the sole migration owner. The due-date reminder columns (`dueSoonReminderSentAt`/`overdueReminderSentAt`) must be migrated in gateway FIRST (Task 4a), then mirrored into task-management-service's own leaner schema copy with no migration commands (Task 4b) — Task 4b must not run before Task 4a's migration has actually applied to the shared database.
- `providerUserMappings` has **no `organizationId` or `providerType` column** — any query resolving a task's assignee to a Collabute `userId` must join through `connectionId` (`providerUserMappings.connectionId == externalTasks.connectionId`), not organization id directly.
- `externalTasks.assigneeUserId` is a dead column (defined, indexed, never written anywhere in this codebase) — do NOT use it; use the `assigneeExternalId → providerUserMappings.providerUserId` join instead, matching `getMyTasks()`'s established pattern.
- All gateway commands run from `/Users/behroozshahabedin/Documents/builds/collabute-gateway`; all task-management-service commands run from `/Users/behroozshahabedin/Documents/builds/collabute-task-management-service`, unless stated otherwise.
- Do NOT fix the pre-existing, unrelated `SUGGESTION_CREATED`/`sourceType: 'SUGGESTION'` bug found during scoping (a notification type that doesn't exist in gateway's real enum, causing every send to 400 silently) — flagged as a separate, pre-existing latent issue, out of scope for this plan (see Non-Goals).

---

### Task 1 (gateway): New `UserNotificationType` enum values + migration

**Files:**
- Modify: `collabute-gateway/src/database/schema/enums.ts`
- Modify: `collabute-gateway/src/product/inbox/inbox.types.ts`
- Modify: `collabute-gateway/src/database/schema/enums.spec.ts` (created in the Meetings phase — add to it)

**Interfaces:**
- Produces: `UserNotificationType` gains `'TASK_COMMENTED'`, `'TASK_DUE_SOON'`, `'TASK_OVERDUE'` — consumed by task-management-service (Tasks 4, 6).

- [ ] **Step 1: Write the failing test**

Add to the existing `enums.spec.ts`:
```ts
  it('includes the tasks-phase notification types', () => {
    expect(userNotificationTypeEnum.enumValues).toEqual(
      expect.arrayContaining(['TASK_COMMENTED', 'TASK_DUE_SOON', 'TASK_OVERDUE']),
    );
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test -- src/database/schema/enums.spec.ts`
Expected: FAIL.

- [ ] **Step 3: Add the three enum values**

In `enums.ts`, append to `userNotificationTypeEnum`'s array (after `'ACTION_ITEM_DETECTED'`, the Meetings-phase addition):
```ts
export const userNotificationTypeEnum = pgEnum('UserNotificationType', [
  'TASK_APPROVED',
  'TASK_UPDATED',
  'TASK_CREATED',
  'MEETING_COMPLETED',
  'TRANSCRIPT_READY',
  'SYNC_COMPLETED',
  'MEETING_STARTING_SOON',
  'ACTION_ITEM_DETECTED',
  'TASK_COMMENTED',
  'TASK_DUE_SOON',
  'TASK_OVERDUE',
]);
```

- [ ] **Step 4: Mirror the same three values in the Zod validation schema**

In `src/product/inbox/inbox.types.ts`, add the same three literals to `createNotificationSchema`'s `type` z.enum array, in the same appended position.

- [ ] **Step 5: Run test to verify it passes**

Run: `pnpm test -- src/database/schema/enums.spec.ts`
Expected: PASS.

- [ ] **Step 6: Generate and apply the migration**

```bash
pnpm run db:generate
pnpm run db:migrate
```
Expected: a new migration file that ONLY adds the three new enum labels (`ALTER TYPE "UserNotificationType" ADD VALUE ...` × 3). No DROP/ALTER TABLE statements.

- [ ] **Step 7: Run the full gateway test suite**

Run: `pnpm test`
Expected: same 5 pre-existing baseline failures as always (mcp-registry, config.service NODE_ENV drift, websocket-proxy, session-enricher, google-oauth), nothing new.

- [ ] **Step 8: Commit**

```bash
git add src/database/schema/enums.ts src/database/schema/enums.spec.ts src/product/inbox/inbox.types.ts drizzle/
git commit -m "feat(inbox): add TASK_COMMENTED, TASK_DUE_SOON, TASK_OVERDUE notification types"
```

---

### Task 2 (gateway): Shared `TaskUpdateEmail` template, registered for all 6 task types

**Files:**
- Create: `collabute-gateway/src/core/email/templates/task-update.tsx`
- Modify: `collabute-gateway/src/core/email/email-templates.registry.ts`
- Modify: `collabute-gateway/src/core/email/email-templates.registry.spec.ts`

**Interfaces:**
- Produces: `EMAIL_TEMPLATES.TASK_CREATED`, `.TASK_UPDATED`, `.TASK_APPROVED`, `.TASK_COMMENTED`, `.TASK_DUE_SOON`, `.TASK_OVERDUE` all registered, sharing one `TaskUpdateEmail` component with per-type subject text.

- [ ] **Step 1: Write the failing tests**

Add to `email-templates.registry.spec.ts` (one representative test per type is enough — they share the same component, so exhaustively re-testing rendering per type would be redundant; test the subject-text differentiation plus one full render):
```ts
  it('has a TASK_CREATED template with a subject mentioning the task title and a working action link', async () => {
    const template = EMAIL_TEMPLATES.TASK_CREATED;
    expect(template).toBeDefined();

    const { subject, react } = template!(
      {
        userId: 'user_1',
        organizationId: 'org_1',
        type: 'TASK_CREATED',
        category: 'TICKET_UPDATE',
        title: 'ENG-123 created',
        description: 'Linear: Fix login bug',
        actionUrl: 'https://linear.app/collabute/issue/ENG-123',
      },
      'https://gateway.collabute.com/email-preferences?token=abc',
    );

    expect(subject).toContain('ENG-123 created');
    const html = await render(react);
    expect(html).toContain('Linear: Fix login bug');
    expect(html).toContain('https://linear.app/collabute/issue/ENG-123');
  });

  it('has distinct, correctly-worded subjects for each of the 6 task notification types', () => {
    const cases: Array<[UserNotificationType, string]> = [
      ['TASK_CREATED', 'ENG-1 created'],
      ['TASK_UPDATED', 'ENG-1 updated'],
      ['TASK_APPROVED', 'Task approved'],
      ['TASK_COMMENTED', 'New comment on ENG-1'],
      ['TASK_DUE_SOON', 'ENG-1 is due soon'],
      ['TASK_OVERDUE', 'ENG-1 is overdue'],
    ];

    for (const [type, title] of cases) {
      const template = EMAIL_TEMPLATES[type];
      expect(template).toBeDefined();
      const { subject } = template!(
        {
          userId: 'user_1',
          organizationId: 'org_1',
          type,
          category: 'TICKET_UPDATE',
          title,
        },
        'https://gateway.collabute.com/email-preferences?token=abc',
      );
      expect(subject).toBe(title);
    }
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test -- src/core/email/email-templates.registry.spec.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the shared template**

`src/core/email/templates/task-update.tsx`:
```tsx
import { Button, Text } from '@react-email/components';
import { BaseLayout } from './base-layout';
import { BRAND } from './brand-tokens';

export interface TaskUpdateEmailProps {
  heading: string;
  description?: string;
  actionUrl?: string;
  preferenceUrl: string;
}

export function TaskUpdateEmail({
  heading,
  description,
  actionUrl,
  preferenceUrl,
}: TaskUpdateEmailProps) {
  return (
    <BaseLayout previewText={heading} heading={heading} preferenceUrl={preferenceUrl}>
      {description ? <Text style={{ color: BRAND.foreground }}>{description}</Text> : null}
      {actionUrl ? (
        <Button
          href={actionUrl}
          style={{
            backgroundColor: BRAND.primary,
            color: '#ffffff',
            padding: '12px 20px',
            borderRadius: '6px',
            fontSize: '14px',
          }}
        >
          View task
        </Button>
      ) : null}
    </BaseLayout>
  );
}
```

- [ ] **Step 4: Register all 6 entries in `EMAIL_TEMPLATES`**

Add the import and 6 entries — the subject is just `input.title` for every type (matches the existing producer-side pattern where `title` is already a fully-formed human string like `"ENG-123 created"` or `"3 action items detected in X"`):
```ts
import { TaskUpdateEmail } from './templates/task-update';
```
```ts
  TASK_CREATED: (input, preferenceUrl) => ({
    subject: input.title,
    react: TaskUpdateEmail({
      heading: input.title,
      description: input.description,
      actionUrl: input.actionUrl,
      preferenceUrl,
    }),
  }),
  TASK_UPDATED: (input, preferenceUrl) => ({
    subject: input.title,
    react: TaskUpdateEmail({
      heading: input.title,
      description: input.description,
      actionUrl: input.actionUrl,
      preferenceUrl,
    }),
  }),
  TASK_APPROVED: (input, preferenceUrl) => ({
    subject: input.title,
    react: TaskUpdateEmail({
      heading: input.title,
      description: input.description,
      actionUrl: input.actionUrl,
      preferenceUrl,
    }),
  }),
  TASK_COMMENTED: (input, preferenceUrl) => ({
    subject: input.title,
    react: TaskUpdateEmail({
      heading: input.title,
      description: input.description,
      actionUrl: input.actionUrl,
      preferenceUrl,
    }),
  }),
  TASK_DUE_SOON: (input, preferenceUrl) => ({
    subject: input.title,
    react: TaskUpdateEmail({
      heading: input.title,
      description: input.description,
      actionUrl: input.actionUrl,
      preferenceUrl,
    }),
  }),
  TASK_OVERDUE: (input, preferenceUrl) => ({
    subject: input.title,
    react: TaskUpdateEmail({
      heading: input.title,
      description: input.description,
      actionUrl: input.actionUrl,
      preferenceUrl,
    }),
  }),
```
(Yes, all 6 entries are identical in shape — this is intentional: the *content* comes entirely from the producer's `title`/`description`/`actionUrl`, only the registry KEY differs per notification type. Do not add a factory/helper to "DRY this up further" — 6 nearly-identical 8-line object entries is clearer than an abstraction that hides which types are registered.)

- [ ] **Step 5: Run test to verify it passes**

Run: `pnpm test -- src/core/email/email-templates.registry.spec.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/core/email/templates/task-update.tsx src/core/email/email-templates.registry.ts src/core/email/email-templates.registry.spec.ts
git commit -m "feat(email): add shared TaskUpdateEmail template, registered for all 6 task notification types"
```

---

### Task 3 (task-management-service): Add `TASK_COMMENTED` notification on comment creation

**Files:**
- Modify: `collabute-task-management-service/src/webhooks/webhook.service.ts`
- Modify: `collabute-task-management-service/src/common/clients/inbox.client.ts`
- Test: `collabute-task-management-service/src/webhooks/webhook.service.spec.ts` (check current coverage first)

**Interfaces:**
- Produces: a new private helper (or extends `createTicketUpdateNotification`'s sibling pattern) that fires `inboxClient.createAndEmitNotification({..., type: 'TASK_COMMENTED', category: 'TICKET_UPDATE'})` from both Linear's `handleCommentCreated` and Jira's `handleJiraCommentEvent`'s `comment_created` branch — only on comment CREATION, never on update/delete (avoids noise from edits).

- [ ] **Step 1: First, run a clean install to confirm the test environment works**

```bash
rm -rf node_modules && pnpm install
npx jest --listTests
```
Expected: lists 20 spec files, no `clearMocksOnScope` errors. If this fails, STOP and report BLOCKED — do not proceed with a broken test environment without confirming why the previously-verified fix (clean reinstall) didn't work this time.

- [ ] **Step 2: Add `'TASK_COMMENTED'` to the local type union**

In `src/common/clients/inbox.client.ts`, add `| 'TASK_COMMENTED'` to `CreateNotificationInput`'s `type` union (after the existing `'SYNC_COMPLETED'` entry — do NOT also add `'MEETING_STARTING_SOON'`/`'ACTION_ITEM_DETECTED'`/anything else; this repo doesn't use those, only gateway and meeting-service do). Do NOT touch the pre-existing `'SUGGESTION_CREATED'` entry — that's a known, separate, out-of-scope bug (see plan's Non-Goals).

- [ ] **Step 3: Write the failing test**

Read the current `webhook.service.spec.ts` first to find its existing mocking conventions for `inboxClient`/`externalTasksService`/`connection` fixtures (there should be existing tests covering `createTicketUpdateNotification`'s callers to model from). Add a test asserting: calling the comment-created path with a connection that has `installerUserId` set and a cached task result in `getTaskByExternalId` results in `inboxClient.createAndEmitNotification` being called with `type: 'TASK_COMMENTED'`, `category: 'TICKET_UPDATE'`, `sourceId: task.externalId`, `actionUrl: task.externalUrl`. Add a second test: when `connection.installerUserId` is falsy, no notification call happens (matching the existing `createTicketUpdateNotification`'s own guard behavior).

- [ ] **Step 4: Run to verify it fails**

Run: `pnpm test -- src/webhooks/webhook.service.spec.ts`
Expected: FAIL.

- [ ] **Step 5: Implement — add a `createTaskCommentedNotification` helper mirroring `createTicketUpdateNotification`'s guard/error-handling shape**

Add this private method to `WebhookService` (matching `createTicketUpdateNotification`'s exact style, lines 669-702):
```ts
  private async createTaskCommentedNotification(
    connection: ConnectionRecord,
    input: {
      providerName: string;
      externalId: string;
      externalKey: string;
      title: string;
      actionUrl: string;
    },
  ): Promise<void> {
    if (!connection.installerUserId || !this.inboxClient.isAvailable()) return;

    try {
      await this.inboxClient.createAndEmitNotification({
        userId: connection.installerUserId,
        organizationId: connection.organizationId,
        category: 'TICKET_UPDATE',
        type: 'TASK_COMMENTED',
        title: `New comment on ${input.externalKey}`,
        description: `${input.providerName}: ${input.title}`,
        sourceType: 'EXTERNAL_TASK',
        sourceId: input.externalId,
        actionUrl: input.actionUrl,
        metadata: {
          providerName: input.providerName,
          externalKey: input.externalKey,
        },
      });
    } catch (error) {
      this.logger.warn('Failed to create task-commented inbox notification', error);
    }
  }
```

- [ ] **Step 6: Call it from Linear's `handleCommentCreated`**

In `handleCommentCreated` (currently lines 306-326), after the existing `this.logger.log(...)` line (do not remove that line), add:
```ts
    void this.createTaskCommentedNotification(connection, {
      providerName: 'Linear',
      externalId: task.externalId,
      externalKey: task.externalKey,
      title: task.title,
      actionUrl: task.externalUrl,
    });
```
(`void`-fired, matching how `createTicketUpdateNotification` is called from the issue handlers — fire-and-forget, doesn't block the webhook response.)

- [ ] **Step 7: Call it from Jira's `handleJiraCommentEvent`**

In the `event === 'comment_created'` branch (currently lines 726-740), after the existing `this.logger.log(...)` line, add the same call using `providerName: 'Jira'`.

- [ ] **Step 8: Run to verify it passes**

Run: `pnpm test -- src/webhooks/webhook.service.spec.ts`
Expected: PASS.

- [ ] **Step 9: Run the full test suite**

Run: `npx jest`
Expected: same result as the Step 1 baseline (51/55 passing, the same 4 pre-existing `cuid2`-ESM failures in unrelated suggestion spec files), no new failures.

- [ ] **Step 10: Commit**

```bash
git add src/webhooks/webhook.service.ts src/webhooks/webhook.service.spec.ts src/common/clients/inbox.client.ts
git commit -m "feat(webhooks): notify on task comment creation (Linear + Jira)"
```

---

### Task 4a (gateway): Due-date reminder schema — dedupe columns (actual migration)

**CORRECTION discovered mid-implementation:** `collabute-task-management-service` does NOT own its own database migrations. Its `package.json` `db:generate`/`db:migrate`/`db:push` scripts are wrapped by `scripts/schema-owner-guard.ts`, which unconditionally exits 1 with: *"The shared PostgreSQL schema is owned by collabute-gateway. Make schema changes in collabute-gateway/src/database/schema, generate/apply migrations there, then copy only the required schema file here."* Both repos share one physical Postgres database; gateway is the sole migration owner. `collabute-gateway/src/database/schema/external-tasks.ts` already exists as the canonical copy (confirmed — it's a fuller version with `relations`/comments; task-management-service's copy is a leaner subset with the same columns). This task does the REAL migration in gateway; Task 4b (below) updates task-management-service's own leaner copy to match, with no migration commands.

**Files:**
- Modify: `collabute-gateway/src/database/schema/external-tasks.ts`
- Test: `collabute-gateway/src/database/schema/external-tasks.spec.ts` (create if none exists — check first)

**Interfaces:**
- Produces: `externalTasks.dueSoonReminderSentAt`, `externalTasks.overdueReminderSentAt` (both nullable timestamps) on the real, shared database table — consumed by Task 4b's schema-copy update and Task 5/6's service methods and cron (in task-management-service, which reads/writes the same physical table via its own Drizzle client pointed at the same `DATABASE_URL`).

- [ ] **Step 1: Check for an existing schema test file for this table in gateway**

`find src/database/schema -iname "external-tasks*"` from `/Users/behroozshahabedin/Documents/builds/collabute-gateway` — if a spec file already exists, add to it; if not, create a new minimal one.

- [ ] **Step 2: Write the failing test**

```ts
import { externalTasks } from './external-tasks';

describe('externalTasks schema — due-date reminder dedupe columns', () => {
  it('has dueSoonReminderSentAt and overdueReminderSentAt columns', () => {
    expect(Object.keys(externalTasks)).toEqual(
      expect.arrayContaining(['dueSoonReminderSentAt', 'overdueReminderSentAt']),
    );
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run (from `collabute-gateway`): `pnpm test -- src/database/schema/external-tasks.spec.ts`
Expected: FAIL.

- [ ] **Step 4: Add the two columns**

In `collabute-gateway/src/database/schema/external-tasks.ts`, add two new nullable timestamp columns to the table definition (place them near `dueDate` for readability, matching this file's existing commented style):
```ts
    dueSoonReminderSentAt: timestamp('due_soon_reminder_sent_at', { withTimezone: true }),
    overdueReminderSentAt: timestamp('overdue_reminder_sent_at', { withTimezone: true }),
```

- [ ] **Step 5: Run test to verify it passes**

Run: `pnpm test -- src/database/schema/external-tasks.spec.ts`
Expected: PASS.

- [ ] **Step 6: Generate and apply the migration**

From `collabute-gateway`:
```bash
pnpm run db:generate
pnpm run db:migrate
```
Expected: a migration that ONLY adds two nullable columns via `ALTER TABLE "external_tasks" ADD COLUMN ...` × 2. No other statements.

- [ ] **Step 7: Run the full gateway test suite**

Run: `pnpm test`
Expected: same 5 pre-existing baseline failures as every prior gateway task in this project (mcp-registry, config.service NODE_ENV drift, websocket-proxy, session-enricher, google-oauth), nothing new.

- [ ] **Step 8: Commit**

```bash
git add src/database/schema/external-tasks.ts src/database/schema/external-tasks.spec.ts drizzle/
git commit -m "feat(tasks): add due-soon/overdue reminder dedupe columns to external_tasks"
```

---

### Task 4b (task-management-service): Mirror the two new columns into this repo's schema copy

**Files:**
- Modify: `collabute-task-management-service/src/database/schema/external-tasks.ts`
- Test: `collabute-task-management-service/src/database/schema/external-tasks.spec.ts` (create if none exists — check first)

**Interfaces:**
- Produces: the same `dueSoonReminderSentAt`/`overdueReminderSentAt` columns, added to THIS repo's leaner schema copy so its own Drizzle queries (Task 5's service methods) can reference them. No migration commands run here — Task 4a already changed the real database; this step only updates the TypeScript type/query-builder definition to match.

- [ ] **Step 1: Confirm Task 4a has already been merged/applied**

Before starting, confirm the gateway-side migration (Task 4a) has actually been applied to the shared database this worktree's `.env`/`DATABASE_URL` points at — e.g. connect and check `\d external_tasks` shows the two new columns, or simply trust that Task 4a's `db:migrate` step already ran successfully against the same shared DB. If you cannot confirm the columns exist on the real table, STOP and report BLOCKED rather than adding a schema-only definition for columns that don't physically exist yet (Drizzle would generate queries referencing them, which would fail at runtime).

- [ ] **Step 2: Write the failing test**

Same test as Task 4a's Step 2, adapted to this repo's leaner file (no comments needed):
```ts
import { externalTasks } from './external-tasks';

describe('externalTasks schema — due-date reminder dedupe columns', () => {
  it('has dueSoonReminderSentAt and overdueReminderSentAt columns', () => {
    expect(Object.keys(externalTasks)).toEqual(
      expect.arrayContaining(['dueSoonReminderSentAt', 'overdueReminderSentAt']),
    );
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `pnpm test -- src/database/schema/external-tasks.spec.ts`
Expected: FAIL.

- [ ] **Step 4: Add the two columns to this repo's copy**

In `collabute-task-management-service/src/database/schema/external-tasks.ts`, add the same two columns, matching this file's existing (comment-free) style — read the current file first to place them consistently (e.g. near `dueDate`):
```ts
    dueSoonReminderSentAt: timestamp('due_soon_reminder_sent_at', { withTimezone: true }),
    overdueReminderSentAt: timestamp('overdue_reminder_sent_at', { withTimezone: true }),
```
Do NOT run `pnpm run db:generate`/`db:migrate`/`db:push` in this repo — they are hard-blocked (`schema-owner-guard.ts`) and the physical migration already happened in gateway (Task 4a). This step is a type-definition-only change.

- [ ] **Step 5: Run test to verify it passes**

Run: `pnpm test -- src/database/schema/external-tasks.spec.ts`
Expected: PASS.

- [ ] **Step 6: Run the full test suite**

Run: `npx jest`
Expected: same baseline (51/55, 4 pre-existing unrelated failures).

- [ ] **Step 7: Commit**

```bash
git add src/database/schema/external-tasks.ts src/database/schema/external-tasks.spec.ts
git commit -m "feat(tasks): mirror due-soon/overdue reminder columns into this repo's schema copy"
```

---

### Task 5 (task-management-service): `ExternalTasksService` reminder-query methods

**Files:**
- Modify: `collabute-task-management-service/src/external-tasks/external-tasks.service.ts`
- Test: `collabute-task-management-service/src/external-tasks/external-tasks.service.spec.ts` (check current coverage — there should be existing tests for `getOverdueTasks`/`getMyTasks` to model from)

**Interfaces:**
- Produces:
  ```ts
  interface TaskReminderCandidate { task: ExternalTask; userId: string }
  getTasksNeedingDueSoonReminder(thresholdHours: number): Promise<TaskReminderCandidate[]>
  getTasksNeedingOverdueReminder(): Promise<TaskReminderCandidate[]>
  markDueSoonReminderSent(taskId: string): Promise<void>
  markOverdueReminderSent(taskId: string): Promise<void>
  ```
  Consumed by Task 6's Inngest cron function.

- [ ] **Step 1: Write the failing tests**

Read the existing `external-tasks.service.spec.ts` first to match its exact drizzle-mocking style (there are existing tests for `getOverdueTasks`/`getMyTasks` — mirror that mock shape precisely, including how joins are mocked if any existing test already covers a joined query; if none does, this is the first joined-query test in this file — build the mock chain to support `.innerJoin()` explicitly). Add tests asserting:
- `getTasksNeedingDueSoonReminder(24)` returns tasks with `dueDate` in the next 24h, `dueSoonReminderSentAt` null, status not DONE/CANCELLED, joined to a resolved `userId` — and excludes a task whose `assigneeExternalId` has no matching `providerUserMappings` row (mock the join to return zero rows for that task).
- `getTasksNeedingOverdueReminder()` returns tasks with `dueDate` in the past, `overdueReminderSentAt` null, same join/exclusion behavior.
- `markDueSoonReminderSent(taskId)` / `markOverdueReminderSent(taskId)` each issue an `UPDATE ... SET <column> = NOW() WHERE id = taskId` (assert the drizzle `update`/`set`/`where` mock chain was called with the right table/column/id).

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm test -- src/external-tasks/external-tasks.service.spec.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

Add these methods to `ExternalTasksService`, near `getOverdueTasks`:
```ts
  async getTasksNeedingDueSoonReminder(
    thresholdHours: number,
  ): Promise<Array<{ task: ExternalTask; userId: string }>> {
    const rows = await this.drizzle.db
      .select({ task: externalTasks, userId: providerUserMappings.userId })
      .from(externalTasks)
      .innerJoin(
        providerUserMappings,
        and(
          eq(providerUserMappings.connectionId, externalTasks.connectionId),
          eq(providerUserMappings.providerUserId, externalTasks.assigneeExternalId),
        ),
      )
      .where(
        and(
          isNotNull(externalTasks.dueDate),
          sql`${externalTasks.dueDate} BETWEEN NOW() AND NOW() + (${thresholdHours} || ' hours')::interval`,
          sql`${externalTasks.status} NOT IN ('DONE', 'CANCELLED')`,
          isNull(externalTasks.dueSoonReminderSentAt),
        ),
      );

    return rows;
  }

  async getTasksNeedingOverdueReminder(): Promise<Array<{ task: ExternalTask; userId: string }>> {
    const rows = await this.drizzle.db
      .select({ task: externalTasks, userId: providerUserMappings.userId })
      .from(externalTasks)
      .innerJoin(
        providerUserMappings,
        and(
          eq(providerUserMappings.connectionId, externalTasks.connectionId),
          eq(providerUserMappings.providerUserId, externalTasks.assigneeExternalId),
        ),
      )
      .where(
        and(
          isNotNull(externalTasks.dueDate),
          sql`${externalTasks.dueDate} < NOW()`,
          sql`${externalTasks.status} NOT IN ('DONE', 'CANCELLED')`,
          isNull(externalTasks.overdueReminderSentAt),
        ),
      );

    return rows;
  }

  async markDueSoonReminderSent(taskId: string): Promise<void> {
    await this.drizzle.db
      .update(externalTasks)
      .set({ dueSoonReminderSentAt: new Date() })
      .where(eq(externalTasks.id, taskId));
  }

  async markOverdueReminderSent(taskId: string): Promise<void> {
    await this.drizzle.db
      .update(externalTasks)
      .set({ overdueReminderSentAt: new Date() })
      .where(eq(externalTasks.id, taskId));
  }
```
Add `providerUserMappings` to this file's existing schema imports if not already imported. Note the `thresholdHours`-as-interval approach (`(${thresholdHours} || ' hours')::interval`) requires `thresholdHours` to be a trusted, code-controlled integer (it always is — called with a literal `24` from the cron, never user input) rather than raw string concatenation of untrusted data; if the implementer prefers, an equivalent parameterized approach (e.g. computing the threshold Date in JS and comparing with `lte`/`gte`) is also acceptable and arguably safer — use your judgment, but if you deviate from the SQL-interval approach, make sure the "between now and now+N hours" semantics stay identical.

- [ ] **Step 4: Run to verify it passes**

Run: `pnpm test -- src/external-tasks/external-tasks.service.spec.ts`
Expected: PASS.

- [ ] **Step 5: Run the full test suite**

Run: `npx jest`
Expected: same baseline.

- [ ] **Step 6: Commit**

```bash
git add src/external-tasks/external-tasks.service.ts src/external-tasks/external-tasks.service.spec.ts
git commit -m "feat(tasks): add due-soon/overdue reminder query and mark-sent methods"
```

---

### Task 6 (task-management-service): Due-date reminder Inngest cron

**Files:**
- Create: `collabute-task-management-service/src/inngest/functions/task-due-date-reminder.function.ts`
- Test: `collabute-task-management-service/src/inngest/functions/task-due-date-reminder.function.spec.ts`
- Modify: `collabute-task-management-service/src/inngest/functions/index.ts`
- Modify: `collabute-task-management-service/src/common/clients/inbox.client.ts`

**Interfaces:**
- Consumes: `ExternalTasksService.getTasksNeedingDueSoonReminder`/`.getTasksNeedingOverdueReminder`/`.markDueSoonReminderSent`/`.markOverdueReminderSent` (Task 5), `InboxClient.createAndEmitNotification` (existing).
- Produces: a new Inngest scheduled function `task-due-date-reminder`, registered in `createInngestFunctions(deps)`'s array — automatically served at the existing `/inngest` endpoint (this repo already has a working `serve()` call, confirmed during scoping — no infra fix needed here, unlike gateway's Foundation-phase Inngest gap).

- [ ] **Step 1: Add `'TASK_DUE_SOON'` and `'TASK_OVERDUE'` to the local type union**

In `src/common/clients/inbox.client.ts`, add `| 'TASK_DUE_SOON' | 'TASK_OVERDUE'` to `CreateNotificationInput`'s `type` union.

- [ ] **Step 2: Write the failing test**

```ts
import { createTaskDueDateReminderFunction } from './task-due-date-reminder.function';

describe('createTaskDueDateReminderFunction', () => {
  function makeStep() {
    return { run: jest.fn(async (_name: string, fn: () => Promise<unknown>) => fn()) };
  }

  it('sends a TASK_DUE_SOON notification for each due-soon candidate and marks it sent', async () => {
    const task = { id: 'task_1', externalKey: 'ENG-1', title: 'Fix bug', externalUrl: 'https://linear.app/x' };
    const externalTasksService = {
      getTasksNeedingDueSoonReminder: jest.fn().mockResolvedValue([{ task, userId: 'user_1' }]),
      getTasksNeedingOverdueReminder: jest.fn().mockResolvedValue([]),
      markDueSoonReminderSent: jest.fn().mockResolvedValue(undefined),
      markOverdueReminderSent: jest.fn().mockResolvedValue(undefined),
    };
    const inboxClient = { createAndEmitNotification: jest.fn().mockResolvedValue({ id: 'notif_1' }) };

    const fn = createTaskDueDateReminderFunction(externalTasksService as never, inboxClient as never);
    const step = makeStep();

    await (fn as unknown as { fn: (args: unknown) => Promise<unknown> }).fn({ step, logger: console });

    expect(inboxClient.createAndEmitNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user_1',
        type: 'TASK_DUE_SOON',
        category: 'TICKET_UPDATE',
        sourceId: 'task_1',
        actionUrl: 'https://linear.app/x',
      }),
    );
    expect(externalTasksService.markDueSoonReminderSent).toHaveBeenCalledWith('task_1');
  });

  it('sends a TASK_OVERDUE notification for each overdue candidate and marks it sent', async () => {
    const task = { id: 'task_2', externalKey: 'ENG-2', title: 'Ship feature', externalUrl: 'https://linear.app/y' };
    const externalTasksService = {
      getTasksNeedingDueSoonReminder: jest.fn().mockResolvedValue([]),
      getTasksNeedingOverdueReminder: jest.fn().mockResolvedValue([{ task, userId: 'user_2' }]),
      markDueSoonReminderSent: jest.fn().mockResolvedValue(undefined),
      markOverdueReminderSent: jest.fn().mockResolvedValue(undefined),
    };
    const inboxClient = { createAndEmitNotification: jest.fn().mockResolvedValue({ id: 'notif_2' }) };

    const fn = createTaskDueDateReminderFunction(externalTasksService as never, inboxClient as never);
    const step = makeStep();

    await (fn as unknown as { fn: (args: unknown) => Promise<unknown> }).fn({ step, logger: console });

    expect(inboxClient.createAndEmitNotification).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user_2', type: 'TASK_OVERDUE', sourceId: 'task_2' }),
    );
    expect(externalTasksService.markOverdueReminderSent).toHaveBeenCalledWith('task_2');
  });

  it('does nothing when there are no candidates', async () => {
    const externalTasksService = {
      getTasksNeedingDueSoonReminder: jest.fn().mockResolvedValue([]),
      getTasksNeedingOverdueReminder: jest.fn().mockResolvedValue([]),
      markDueSoonReminderSent: jest.fn(),
      markOverdueReminderSent: jest.fn(),
    };
    const inboxClient = { createAndEmitNotification: jest.fn() };

    const fn = createTaskDueDateReminderFunction(externalTasksService as never, inboxClient as never);
    const step = makeStep();

    await (fn as unknown as { fn: (args: unknown) => Promise<unknown> }).fn({ step, logger: console });

    expect(inboxClient.createAndEmitNotification).not.toHaveBeenCalled();
  });
});
```

Note: this test's exact invocation shape (`(fn as unknown as {fn: ...}).fn(...)`) assumes `inngest.createFunction()`'s returned object exposes its handler as a `.fn` property — confirm this against the ACTUAL installed `inngest` package version in this repo before trusting it (the Meetings-phase plan made a wrong assumption about a similar internal property name — `onFailureFn` vs `onFailure` — and had to correct it after checking compiled package internals; do the same check here: `grep -rn "\.fn\b" node_modules/.pnpm/inngest@*/node_modules/inngest/components/InngestFunction.js` or equivalent, or just check how `email-send.workflow.spec.ts` in the sibling gateway repo invoked its own `createFunction()` result if you can access it as a reference. Fix the invocation shape if it differs — this is a test-wiring detail, not a reason to change the production function's behavior.

- [ ] **Step 3: Run to verify it fails**

Run: `pnpm test -- src/inngest/functions/task-due-date-reminder.function.spec.ts`
Expected: FAIL — module doesn't exist.

- [ ] **Step 4: Implement**

`src/inngest/functions/task-due-date-reminder.function.ts`:
```ts
import { inngest } from '../inngest.client';
import type { ExternalTasksService } from '../../external-tasks/external-tasks.service';
import type { InboxClient } from '../../common/clients/inbox.client';

const DUE_SOON_THRESHOLD_HOURS = 24;

export function createTaskDueDateReminderFunction(
  externalTasksService: ExternalTasksService,
  inboxClient: InboxClient,
) {
  return inngest.createFunction(
    { id: 'task-due-date-reminder', retries: 1 },
    { cron: '0 * * * *' },
    async ({ step, logger }) => {
      const dueSoon = await step.run('find-due-soon', () =>
        externalTasksService.getTasksNeedingDueSoonReminder(DUE_SOON_THRESHOLD_HOURS),
      );

      for (const candidate of dueSoon) {
        await step.run(`notify-due-soon-${candidate.task.id}`, async () => {
          if (!inboxClient.isAvailable()) return;
          await inboxClient.createAndEmitNotification({
            userId: candidate.userId,
            organizationId: candidate.task.organizationId,
            category: 'TICKET_UPDATE',
            type: 'TASK_DUE_SOON',
            title: `${candidate.task.externalKey} is due soon`,
            description: candidate.task.title,
            sourceType: 'EXTERNAL_TASK',
            sourceId: candidate.task.id,
            actionUrl: candidate.task.externalUrl,
          });
          await externalTasksService.markDueSoonReminderSent(candidate.task.id);
        });
      }

      const overdue = await step.run('find-overdue', () =>
        externalTasksService.getTasksNeedingOverdueReminder(),
      );

      for (const candidate of overdue) {
        await step.run(`notify-overdue-${candidate.task.id}`, async () => {
          if (!inboxClient.isAvailable()) return;
          await inboxClient.createAndEmitNotification({
            userId: candidate.userId,
            organizationId: candidate.task.organizationId,
            category: 'TICKET_UPDATE',
            type: 'TASK_OVERDUE',
            title: `${candidate.task.externalKey} is overdue`,
            description: candidate.task.title,
            sourceType: 'EXTERNAL_TASK',
            sourceId: candidate.task.id,
            actionUrl: candidate.task.externalUrl,
          });
          await externalTasksService.markOverdueReminderSent(candidate.task.id);
        });
      }

      logger.info('Task due-date reminders processed', {
        dueSoon: dueSoon.length,
        overdue: overdue.length,
      });

      return { dueSoon: dueSoon.length, overdue: overdue.length };
    },
  );
}
```
Note: `candidate.task.id` is used as part of each `step.run` name (`notify-due-soon-${id}`) — Inngest step names must be stable and unique within a single function run for its memoization/retry semantics to work correctly; using the task id (not an array index) is intentional so a retry after a partial failure doesn't re-notify already-succeeded tasks. Confirm this reasoning holds against the actual Inngest step-memoization behavior (same due diligence as the Meetings phase's `onFailure` shape check) before trusting it blindly — if per-item dynamic step names turn out to behave differently than assumed, escalate rather than guessing.

- [ ] **Step 5: Register the function**

In `src/inngest/functions/index.ts`, add the import and array entry:
```ts
import { createTaskDueDateReminderFunction } from './task-due-date-reminder.function';
```
```ts
export function createInngestFunctions(deps: InngestFunctionDeps) {
  return [
    createExternalTaskSyncFunction(deps.externalTasksService, deps.drizzle),
    createExternalTaskSyncDebouncedFunction(deps.externalTasksService, deps.drizzle),
    createScheduledExternalTaskReconciliationFunction(deps.drizzle, deps.inngestService),
    createTaskDueDateReminderFunction(deps.externalTasksService, deps.inboxClient),
  ];
}
```
Check `InngestFunctionDeps`'s current interface — if it doesn't already include `inboxClient`, add it, and confirm `InngestController.onModuleInit()` (which builds this `deps` object) already has `InboxClient` injected as a constructor dependency; if not, add it there too (constructor injection, matching the existing pattern for `externalTasksService`/`drizzle`).

- [ ] **Step 6: Run to verify it passes**

Run: `pnpm test -- src/inngest/functions/task-due-date-reminder.function.spec.ts`
Expected: PASS.

- [ ] **Step 7: Run the full test suite**

Run: `npx jest`
Expected: same baseline (51/55, 4 pre-existing unrelated failures) plus this new spec passing — so 54/58 (or however many new tests were added).

- [ ] **Step 8: Commit**

```bash
git add src/inngest/functions/task-due-date-reminder.function.ts src/inngest/functions/task-due-date-reminder.function.spec.ts src/inngest/functions/index.ts src/common/clients/inbox.client.ts
git commit -m "feat(tasks): add hourly due-soon/overdue reminder Inngest cron"
```

---

## What this plan intentionally does NOT do

- Does not fix the pre-existing `SUGGESTION_CREATED`/`sourceType: 'SUGGESTION'` bug (a notification type/sourceType combination that doesn't exist in gateway's real enum, silently 400-rejected on every send) — unrelated to task-assigned/updated/commented/due-date work, flagged as a separate latent issue for a future fix.
- Does not change WHO gets notified for task created/updated/approved — these remain targeted at `connection.installerUserId` (the org's integration installer), not the actual task assignee, matching pre-existing behavior. Fixing "notify the real assignee" would require wiring `providerUserMappings` resolution into the existing create/update call sites too, which is a bigger architectural change than "add email content to existing events" — explicitly out of scope. The due-date reminder cron (Task 6) is the one exception that MUST resolve a real per-user target, since "remind everyone in the org about every overdue task" would be meaningless.
- Does not add comment-edit or comment-delete notifications — only comment creation, to avoid noise.
- Does not touch the dead `externalTasks.assigneeUserId` column — the `assigneeExternalId → providerUserMappings` join is used instead, per existing codebase convention.
- Does not fix the 4 pre-existing, unrelated jest failures caused by `@paralleldrive/cuid2`'s ESM/CJS transform gap (`suggestion-modifier.service.spec.ts` and 3 others) — confirmed pre-existing before this plan, not touched by any of these 6 tasks.
