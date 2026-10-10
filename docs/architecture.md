# Task Management Service Architecture

The Task Management Service provides bi-directional sync with external task providers (Linear, Jira) and AI-powered task suggestions based on meeting context.

## Service Structure

```
src/
├── ai/                       # AI integration
│   ├── ai.module.ts
│   ├── openrouter.service.ts # Vercel AI Gateway AI SDK client
│   └── index.ts
│
├── providers/                # Multi-provider abstraction
│   ├── types/
│   │   ├── task-provider.interface.ts  # Core provider interface
│   │   ├── normalized-task.types.ts    # Common task model
│   │   └── index.ts
│   ├── linear/
│   │   ├── linear-task.provider.ts     # Linear implementation
│   │   ├── linear-status-mapper.ts     # Status/priority mapping
│   │   └── index.ts
│   ├── provider-factory.service.ts     # Provider instance factory
│   ├── providers.module.ts
│   └── index.ts
│
├── external-tasks/           # Bi-directional sync
│   ├── external-tasks.service.ts       # CRUD & sync logic
│   ├── external-tasks.controller.ts    # REST endpoints
│   ├── external-tasks.module.ts
│   └── index.ts
│
├── webhooks/                 # Webhook handling
│   ├── webhook.service.ts    # Signature verification, parsing
│   ├── webhook.controller.ts # Webhook receiver endpoints
│   ├── webhooks.module.ts
│   └── index.ts
│
├── suggestions/              # AI suggestion engine
│   ├── suggestion.types.ts             # Type definitions
│   ├── suggestion-generator.service.ts # AI generation
│   ├── suggestion-executor.service.ts  # Approval execution
│   ├── suggestions.service.ts          # CRUD operations
│   ├── suggestions.controller.ts       # REST endpoints
│   ├── suggestions.module.ts
│   └── index.ts
│
├── database/schema/          # Database schema (copied from gateway)
│   ├── enums.ts
│   ├── task-providers.ts
│   ├── external-tasks.ts
│   ├── suggestions.ts
│   └── index.ts
│
├── inngest/                  # Event-driven workflows
│   ├── inngest.client.ts
│   ├── inngest.service.ts
│   ├── inngest.types.ts
│   └── inngest.module.ts
│
└── app.module.ts
```

## Provider Abstraction

### TaskProvider Interface

All task providers implement this interface:

```typescript
interface TaskProvider {
  readonly providerType: TaskProviderType;

  initialize(config: ProviderConnectionConfig): Promise<void>;

  // CRUD
  createTask(input: CreateTaskInput): Promise<NormalizedTask>;
  updateTask(id: string, updates: UpdateTaskInput): Promise<NormalizedTask>;
  deleteTask(id: string): Promise<void>;
  getTask(id: string): Promise<NormalizedTask | null>;

  // Bulk operations
  listTasks(
    options: ListTasksOptions,
  ): Promise<PaginatedResult<NormalizedTask>>;
  searchTasks(
    query: string,
    options?: SearchOptions,
  ): Promise<NormalizedTask[]>;
  getTasksSince(since: Date, projectId?: string): Promise<NormalizedTask[]>;

  // Users & Projects
  getUsers(projectId?: string): Promise<ProviderUser[]>;
  getProjects(): Promise<ProviderProject[]>;

  // Webhooks
  verifyWebhookSignature(payload: string, signature: string): boolean;
  parseWebhookPayload(payload: unknown): WebhookEvent;

  // Status mapping
  mapStatusToProvider(status: NormalizedTaskStatus): string;
  mapStatusFromProvider(providerStatus: string): NormalizedTaskStatus;
  mapPriorityToProvider(priority: NormalizedTaskPriority): number | string;
  mapPriorityFromProvider(
    providerPriority: number | string,
  ): NormalizedTaskPriority;
}
```

### Adding a New Provider

1. Create `src/providers/<provider>/` directory
2. Implement `<Provider>TaskProvider` class
3. Create `<provider>-status-mapper.ts` for status/priority mapping
4. Register in `TaskProviderFactoryService`

Example for Jira:

```typescript
// src/providers/jira/jira-task.provider.ts
export class JiraTaskProvider implements TaskProvider {
  readonly providerType: TaskProviderType = 'JIRA';

  async initialize(config: ProviderConnectionConfig): Promise<void> {
    // Initialize Jira API client
  }

  async createTask(input: CreateTaskInput): Promise<NormalizedTask> {
    // Call Jira API, map response to NormalizedTask
  }

  // ... implement all interface methods
}
```

## External Tasks Module

### Sync Strategy

1. **Full Sync** - Fetch all tasks from provider, upsert into cache
2. **Incremental Sync** - Use `sync_cursor` to fetch only updated tasks
3. **Webhook Sync** - Real-time updates via provider webhooks

### Conflict Resolution

```typescript
// Decision logic
if (external.updatedAt > local.lastSyncedAt + 60_000) {
  // External wins - more than 1 minute newer
  return external;
}

// Otherwise, field-level merge
return mergeFields(local, external, {
  statusWins: 'external',
  priorityWins: 'external',
  titleWins: 'latest',
  descriptionWins: 'latest',
});
```

## AI Suggestions Module

### Generation Flow

```
┌─────────────┐    ┌───────────────────┐    ┌─────────────┐
│   Meeting   │───▶│  Suggestion Gen   │───▶│  Database   │
│  Completed  │    │     Service       │    │  (Pending)  │
└─────────────┘    └───────────────────┘    └─────────────┘
                           │
                           ▼
                   ┌───────────────┐
                   │   AI Service  │
                   │ (Vercel SDK)  │
                   └───────────────┘
```

### AI Prompt Strategy

The AI analyzes:

1. Meeting transcript summary
2. Pre-extracted action items
3. Existing tasks (to avoid duplicates)

Returns suggestions with:

- Type (CREATE_TASK, UPDATE_TASK, etc.)
- Confidence score (0.0 - 1.0)
- Source context (transcript excerpt)
- Proposed changes

### Execution Flow

```
┌──────────┐    ┌───────────────┐    ┌──────────────┐    ┌──────────┐
│ Pending  │───▶│    Approve    │───▶│   Execute    │───▶│ External │
│Suggestion│    │  (User/API)   │    │   Provider   │    │ Provider │
└──────────┘    └───────────────┘    └──────────────┘    └──────────┘
                       │
                       ▼
                ┌──────────────┐
                │ Modify First │
                │  (Optional)  │
                └──────────────┘
```

## API Reference

### External Tasks

```bash
# List tasks
GET /api/external-tasks?organizationId=xxx&connectionId=xxx&status=TODO

# Get single task
GET /api/external-tasks/:id

# Trigger sync
POST /api/external-tasks/sync
Body: { organizationId: string, providerType: string, fullSync?: boolean }

# Create task in provider
POST /api/external-tasks
Body: { connectionId: string, title: string, description?: string, ... }

# Update task in provider
PATCH /api/external-tasks/:id
Body: { title?: string, status?: string, ... }
```

### Suggestions

```bash
# List suggestions
GET /api/suggestions?organizationId=xxx&status=PENDING

# Get pending count
GET /api/suggestions/pending-count?organizationId=xxx

# Get single suggestion
GET /api/suggestions/:id

# Generate suggestions from meeting
POST /api/suggestions/generate
Body: {
  meetingId: string,
  organizationId: string,
  userId: string,
  transcriptSummary: string,
  actionItems?: string[],
  connectionId?: string,
  providerType?: string,
  targetProjectId?: string
}

# Approve suggestion
POST /api/suggestions/:id/approve
Body: {
  userId: string,
  modifications?: {
    title?: string,
    description?: string,
    priority?: string,
    dueDate?: string
  }
}

# Reject suggestion
POST /api/suggestions/:id/reject
Body: { userId: string, reason?: string }
```

### Webhooks

```bash
# Linear webhook receiver
POST /api/webhooks/linear
Headers: Linear-Signature: xxx
Body: { action: string, type: string, data: {...} }
```

## Inngest Events

### Emitted Events

| Event                                             | Payload                       | Trigger              |
| ------------------------------------------------- | ----------------------------- | -------------------- |
| `task-management/linear-issue.synced`             | taskId, linearIssueId, status | After task sync      |
| `task-management/external-webhook.received`       | providerType, payload         | Webhook received     |
| `task-management/external-task-sync.requested`    | orgId, providerType           | Manual sync          |
| `task-management/suggestion-generation.requested` | meetingId, context            | Generate suggestions |

### Listened Events

| Event                          | Action                        |
| ------------------------------ | ----------------------------- |
| `meeting/processing.completed` | Trigger suggestion generation |

## Environment Variables

```bash
# Database (same as gateway)
DATABASE_URL=postgresql://...

# Redis
REDIS_URL=redis://...

# Vercel AI Gateway
AI_GATEWAY_API_KEY=your-vercel-ai-gateway-key
# Text generation is pinned to anthropic/claude-haiku-5.5

# Linear
LINEAR_CLIENT_ID=xxx
LINEAR_CLIENT_SECRET=xxx
LINEAR_WEBHOOK_SECRET=xxx

# Service key (for internal auth)
INTERNAL_SERVICE_KEY=xxx
```

## Testing

```bash
# Run all tests
bun test

# Run specific module
bun test providers
bun test suggestions

# Type check
bun run tsc --noEmit
```

## Deployment Notes

1. Ensure `AI_GATEWAY_API_KEY` is set for suggestion generation
2. Configure Linear webhook URL: `https://api.collabute.com/api/webhooks/linear`
3. Store `LINEAR_WEBHOOK_SECRET` securely
4. Run database migrations via gateway first
