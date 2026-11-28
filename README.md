# Collabute Task Management Service

A microservice for managing external task management integrations (Linear, Jira, Asana, etc.) as part of the Collabute AI platform.

## Overview

The Task Management Service handles bidirectional synchronization between Collabute's internal task system and external project management tools. Currently supports **Linear**, with planned support for Jira, Asana, and other tools.

### Key Features

- **Linear OAuth Integration** - Connect Linear workspaces to organizations
- **Issue Synchronization** - Sync tasks from meetings to Linear issues
- **User Matching** - Automatically match platform users to Linear users via email/name
- **Team Management** - List, sync, and set default Linear teams
- **Retry Logic** - Automatic retry with exponential backoff for failed syncs

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                        API Gateway                               │
│                    (Authentication Layer)                        │
└─────────────────────────┬───────────────────────────────────────┘
                          │ x-user-id, x-organization-id headers
                          ▼
┌─────────────────────────────────────────────────────────────────┐
│                Task Management Service (Port 3004)               │
├─────────────────────────────────────────────────────────────────┤
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────────────────┐  │
│  │   Linear    │  │   (Future)  │  │       (Future)          │  │
│  │  Module     │  │    Jira     │  │        Asana            │  │
│  └─────────────┘  └─────────────┘  └─────────────────────────┘  │
├─────────────────────────────────────────────────────────────────┤
│  Shared: Config | Database | Redis | Common | Inngest           │
└─────────────────────────────────────────────────────────────────┘
                          │
                          ▼
┌─────────────────────────────────────────────────────────────────┐
│                    Shared PostgreSQL Database                    │
│  (linear_workspaces, linear_identities, linear_teams,           │
│   task_linear_issues, + reference tables)                        │
└─────────────────────────────────────────────────────────────────┘
```

## Tech Stack

| Component       | Technology               |
| --------------- | ------------------------ |
| Framework       | NestJS 11                |
| Runtime         | Node.js / Bun            |
| Database        | PostgreSQL + Drizzle ORM |
| Validation      | Zod v4                   |
| Cache           | Redis (ioredis)          |
| Events          | Inngest                  |
| Package Manager | Bun                      |

## Project Structure

```
src/
├── config/                    # Environment configuration
│   ├── config.types.ts        # Zod schema for env validation
│   ├── config.module.ts       # NestJS config module
│   └── index.ts
│
├── database/                  # Database layer
│   ├── schema/
│   │   ├── enums.ts           # LinearSyncStatus, TaskStatus, etc.
│   │   ├── linear.ts          # Linear-owned tables
│   │   ├── references.ts      # Read-only reference tables
│   │   ├── utils.ts           # CUID2 ID generation
│   │   └── index.ts
│   ├── pool.ts                # PostgreSQL connection pool
│   ├── drizzle.service.ts     # Drizzle ORM service
│   ├── database.module.ts
│   └── index.ts
│
├── common/                    # Shared utilities
│   ├── decorators/
│   │   ├── public.decorator.ts      # @Public() - bypass auth
│   │   ├── current-user.decorator.ts # @CurrentUser() - get user
│   │   └── index.ts
│   ├── guards/
│   │   ├── internal-auth.guard.ts   # Validates x-user-id headers
│   │   └── index.ts
│   ├── filters/
│   │   ├── http-exception.filter.ts # Global exception handler
│   │   └── index.ts
│   ├── interceptors/
│   │   ├── transform.interceptor.ts
│   │   └── index.ts
│   ├── pipes/
│   │   ├── zod-validation.pipe.ts
│   │   └── index.ts
│   ├── services/
│   │   ├── token-encryption.service.ts # AES-256-GCM encryption
│   │   └── index.ts
│   ├── common.module.ts
│   └── index.ts
│
├── redis/                     # Redis caching
│   ├── redis.service.ts
│   ├── redis.module.ts
│   └── index.ts
│
├── inngest/                   # Event-driven workflows
│   ├── inngest.types.ts       # Event type definitions
│   ├── inngest.client.ts      # Inngest client configuration
│   ├── inngest.service.ts     # Event emission service
│   ├── inngest.module.ts
│   └── index.ts
│
├── linear/                    # Linear integration
│   ├── linear.types.ts        # Zod schemas & TypeScript types
│   ├── linear-oauth.service.ts    # OAuth flow & workspace management
│   ├── linear-api.service.ts      # GraphQL API client
│   ├── linear-sync.service.ts     # Task ↔ Issue synchronization
│   ├── linear-user-matcher.service.ts # User matching logic
│   ├── linear.controller.ts       # REST endpoints
│   ├── linear.module.ts
│   └── index.ts
│
├── app.controller.ts          # Health check endpoints
├── app.module.ts              # Root module
└── main.ts                    # Application bootstrap
```

## Database Schema

### Owned Tables (managed by this service)

#### `linear_workspaces`

Stores Linear workspace connections per organization.

| Column                   | Type      | Description                     |
| ------------------------ | --------- | ------------------------------- |
| id                       | text      | Primary key (CUID2)             |
| linear_organization_id   | text      | Linear org ID                   |
| linear_organization_name | text      | Linear org name                 |
| access_token             | text      | Encrypted OAuth token           |
| refresh_token            | text      | Encrypted refresh token         |
| token_expires_at         | timestamp | Token expiration                |
| default_team_id          | text      | Default team for issue creation |
| default_team_name        | text      | Default team name               |
| installer_user_id        | text      | User who installed              |
| organization_id          | text      | Platform org ID (unique)        |
| created_at               | timestamp | Creation time                   |
| updated_at               | timestamp | Last update                     |

#### `linear_identities`

Maps platform users to Linear users.

| Column              | Type | Description         |
| ------------------- | ---- | ------------------- |
| id                  | text | Primary key (CUID2) |
| linear_user_id      | text | Linear user ID      |
| linear_email        | text | Linear user email   |
| linear_display_name | text | Linear display name |
| user_id             | text | Platform user ID    |
| workspace_id        | text | Linear workspace ID |

#### `linear_teams`

Cached Linear teams for workspaces.

| Column           | Type | Description            |
| ---------------- | ---- | ---------------------- |
| id               | text | Primary key (CUID2)    |
| linear_team_id   | text | Linear team ID         |
| linear_team_name | text | Team name              |
| linear_team_key  | text | Team key (e.g., "ENG") |
| workspace_id     | text | Linear workspace ID    |

#### `task_linear_issues`

Tracks task → Linear issue sync status.

| Column           | Type      | Description                 |
| ---------------- | --------- | --------------------------- |
| id               | text      | Primary key (CUID2)         |
| linear_issue_id  | text      | Linear issue ID             |
| linear_issue_key | text      | Issue key (e.g., "ENG-123") |
| linear_issue_url | text      | Issue URL                   |
| sync_status      | enum      | PENDING, SYNCED, FAILED     |
| sync_attempts    | integer   | Number of sync attempts     |
| last_synced_at   | timestamp | Last successful sync        |
| sync_error       | text      | Last error message          |
| task_id          | text      | Platform task ID (unique)   |
| workspace_id     | text      | Linear workspace ID         |

### Reference Tables (read-only, owned by other services)

- `users` - User accounts (owned by API Gateway)
- `members` - Organization memberships (owned by API Gateway)
- `organizations` - Organizations (owned by API Gateway)
- `tasks` - Meeting tasks (owned by Meeting Service)
- `meetings` - Meetings (owned by Meeting Service)

## API Endpoints

### Linear OAuth

| Method | Endpoint                     | Description                     |
| ------ | ---------------------------- | ------------------------------- |
| GET    | `/api/linear/oauth/install`  | Initiate OAuth flow             |
| GET    | `/api/linear/oauth/callback` | OAuth callback (public)         |
| GET    | `/api/linear/status`         | Get workspace connection status |
| POST   | `/api/linear/disconnect`     | Disconnect Linear workspace     |

### Teams

| Method | Endpoint                    | Description            |
| ------ | --------------------------- | ---------------------- |
| GET    | `/api/linear/teams`         | List Linear teams      |
| POST   | `/api/linear/teams/sync`    | Sync teams from Linear |
| POST   | `/api/linear/teams/default` | Set default team       |

### Users

| Method | Endpoint                 | Description                 |
| ------ | ------------------------ | --------------------------- |
| POST   | `/api/linear/sync-users` | Sync and match Linear users |

### Task Sync

| Method | Endpoint                           | Description               |
| ------ | ---------------------------------- | ------------------------- |
| POST   | `/api/tasks/:taskId/linear/sync`   | Sync task to Linear issue |
| GET    | `/api/tasks/:taskId/linear/status` | Get sync status           |
| POST   | `/api/tasks/:taskId/linear/retry`  | Retry failed sync         |

### Health

| Method | Endpoint  | Description              |
| ------ | --------- | ------------------------ |
| GET    | `/health` | Health check (public)    |
| GET    | `/ready`  | Readiness check (public) |

## Authentication

This service uses **internal authentication** via HTTP headers set by the API Gateway:

| Header              | Description                   |
| ------------------- | ----------------------------- |
| `x-user-id`         | Authenticated user ID         |
| `x-organization-id` | User's active organization ID |

Endpoints marked with `@Public()` bypass authentication (OAuth callbacks, health checks).

## Environment Variables

| Variable               | Required | Default               | Description                        |
| ---------------------- | -------- | --------------------- | ---------------------------------- |
| `PORT`                 | No       | 3004                  | Server port                        |
| `NODE_ENV`             | No       | development           | Environment                        |
| `DATABASE_URL`         | Yes      | -                     | PostgreSQL connection string       |
| `REDIS_URL`            | Yes      | -                     | Redis connection string            |
| `ENCRYPTION_KEY`       | Yes      | -                     | 32+ char encryption key for tokens |
| `LINEAR_CLIENT_ID`     | No       | -                     | Linear OAuth client ID             |
| `LINEAR_CLIENT_SECRET` | No       | -                     | Linear OAuth client secret         |
| `APP_URL`              | No       | http://localhost:3004 | Service URL                        |
| `FRONTEND_URL`         | No       | http://localhost:3001 | Frontend URL for redirects         |
| `CORS_ORIGINS`         | No       | http://localhost:3000 | Allowed CORS origins               |
| `INNGEST_EVENT_KEY`    | No       | -                     | Inngest event key                  |
| `INNGEST_SIGNING_KEY`  | No       | -                     | Inngest signing key                |

## Getting Started

### Prerequisites

- Bun 1.0+
- PostgreSQL 14+
- Redis 6+
- Linear OAuth app (for Linear integration)

### Installation

```bash
# Clone the repository
cd collabute-task-management-service

# Install dependencies
bun install

# Copy environment file
cp .env.example .env

# Edit .env with your configuration
```

### Database Setup

This service shares a database with other Collabute services. Migrations are managed centrally.

```bash
# Generate migrations (if schema changed)
bun run db:generate

# Run migrations
bun run db:migrate

# Open Drizzle Studio (optional)
bun run db:studio
```

### Running the Service

```bash
# Development
bun run start:dev

# Production build
bun run build
bun run start:prod

# Run tests
bun run test
```

## Linear Integration Setup

1. **Create a Linear OAuth Application**
   - Go to Linear Settings → API → OAuth Applications
   - Create a new application
   - Set redirect URI to `{APP_URL}/api/linear/oauth/callback`
   - Copy Client ID and Client Secret

2. **Configure Environment**

   ```env
   LINEAR_CLIENT_ID=your_client_id
   LINEAR_CLIENT_SECRET=your_client_secret
   ```

3. **Connect a Workspace**
   - User visits `/api/linear/oauth/install`
   - Authorizes the app in Linear
   - Redirected back with workspace connected

4. **Set Default Team**

   ```bash
   # List teams
   GET /api/linear/teams

   # Set default
   POST /api/linear/teams/default
   { "teamId": "team-uuid" }
   ```

5. **Sync Users**
   ```bash
   POST /api/linear/sync-users
   { "teamId": "team-uuid" }
   ```

## Sync Flow

```
┌─────────────┐     ┌──────────────────┐     ┌─────────────┐
│   Meeting   │────▶│  Task Extracted  │────▶│  Task DB    │
│   Service   │     │                  │     │             │
└─────────────┘     └──────────────────┘     └──────┬──────┘
                                                    │
                                                    ▼
┌─────────────┐     ┌──────────────────┐     ┌─────────────┐
│   Linear    │◀────│  Sync to Linear  │◀────│  API Call   │
│   API       │     │                  │     │             │
└─────────────┘     └──────────────────┘     └─────────────┘
                                                    │
                                                    ▼
                                            ┌─────────────┐
                                            │  Inngest    │
                                            │  Event      │
                                            └─────────────┘
```

1. Task is created in Meeting Service
2. Client/Inngest triggers sync via `POST /api/tasks/:id/linear/sync`
3. Service creates Linear issue via GraphQL API
4. Sync status is stored in `task_linear_issues`
5. Inngest event emitted for downstream processing

## Error Handling

### Sync Retry Logic

- Maximum 3 sync attempts per task
- Errors are categorized:
  - **Authentication errors** → Prompt reconnection
  - **Rate limit errors** → Retry later
  - **Network errors** → Retry with backoff
  - **Team not found** → Update default team

### Token Refresh

Linear access tokens don't expire (no refresh needed), but the service handles:

- Token revocation detection (401 responses)
- Automatic cache invalidation
- User-friendly reconnection prompts

## Events

### Emitted Events

| Event                                 | Description                             |
| ------------------------------------- | --------------------------------------- |
| `task-management/linear-issue.synced` | Emitted when a task is synced to Linear |

### Event Payload

```typescript
interface LinearIssueSyncedEventData {
  taskId: string;
  linearIssueId: string;
  linearIssueKey: string;
  syncStatus: 'PENDING' | 'SYNCED' | 'FAILED';
}
```

## Security

- **Token Encryption**: OAuth tokens encrypted with AES-256-GCM
- **Header Authentication**: Trusts API Gateway headers only
- **Organization Isolation**: All queries scoped to organization
- **Input Validation**: Zod schemas on all inputs

## Future Integrations

The service is designed for extensibility:

```
src/
├── linear/          # ✅ Implemented
├── jira/            # 🔜 Planned
├── asana/           # 🔜 Planned
├── clickup/         # 🔜 Planned
└── notion/          # 🔜 Planned
```

Each integration follows the same pattern:

- `{tool}.types.ts` - Type definitions
- `{tool}-oauth.service.ts` - OAuth handling
- `{tool}-api.service.ts` - API client
- `{tool}-sync.service.ts` - Sync logic
- `{tool}.controller.ts` - REST endpoints
- `{tool}.module.ts` - Module definition

## Deployment

### AWS

The service runs on AWS as the `task-management` process, built from this repo's Dockerfile (infrastructure lives in the `collabute-infra` CDK app):

- **PROD**: ECS Fargate behind an ALB at `https://tasks-api.collabute.ai`, deployed on every push to `main` (`.github/workflows/deploy-aws.yml`)

There is no DEV environment: merges to `develop` deploy nothing.

Health check: `GET /health`. Environment variables live in SSM Parameter Store at `/collabute/prod/task-management/<KEY>`; change a value there, then redeploy the service.

### Docker

```dockerfile
FROM oven/bun:1
WORKDIR /app
COPY package.json bun.lockb ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build
CMD ["bun", "run", "start:prod"]
```

### Environment

Ensure all required environment variables are set in production:

- Use a strong `ENCRYPTION_KEY` (32+ random characters)
- Set proper `CORS_ORIGINS` for your domains
- Configure `INNGEST_*` keys for production Inngest

## License

Proprietary - Collabute AI
