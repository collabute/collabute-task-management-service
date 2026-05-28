# Collabute Task Management Service

## Project Overview

This service handles task management and Linear integration for the Collabute platform.

## Microservice Architecture

All services are located in `/Users/behroozshahabedin/Documents/builds/`:

| Service                   | Directory                           | Description                                        |
| ------------------------- | ----------------------------------- | -------------------------------------------------- |
| **API Gateway**           | `collabute-gateway`                 | Auth, session management, request routing          |
| **Meeting Service**       | `collabute-meeting-service`         | Meetings, audio, transcription, calendar           |
| **Task Service**          | `collabute-task-management-service` | Task management, Linear integration (THIS SERVICE) |
| **Communication Service** | `collabute-communication-service`   | Notifications, Slack integration                   |
| **Desktop App**           | `collabute-desktop`                 | macOS Electron app for recording                   |

## Database Schema Management

**IMPORTANT: This service does NOT manage database migrations.**

### How migrations actually run

Gateway Railway deploys run `bun run migrate:deploy` automatically (`collabute-gateway/railway.json` → `scripts/migrate.ts`). **No manual migrate step on DEV or PROD.**

### Rules

1. **Schema source of truth is `collabute-gateway`** — generate and commit migration SQL there only
2. **This service has schema copies** — For type safety and Drizzle queries only
3. **Never run `drizzle-kit push`, `db:migrate`, or `migrate:*` from this service**
4. **Shared database** — Connects to the same PostgreSQL as gateway

### Adding or changing columns/tables

1. Edit schema in **`collabute-gateway`** → `bun run db:generate` → commit `drizzle/`
2. Copy updated schema file(s) to this service's `src/database/schema/`
3. Deploy **gateway first** (migrations apply on preDeploy)
4. Deploy this service after gateway succeeds

### Agents must NOT

- Add drizzle migration files in this repo
- Tell users to run SQL or `migrate:prod` manually
- List manual migration steps in PR/ship checklists

See `collabute-gateway/AGENTS.md` for full details.

## Tech Stack

- **Framework**: NestJS
- **Database**: PostgreSQL with Drizzle ORM
- **Integration**: Linear API
- **Package Manager**: bun

## Common Commands

```bash
bun install            # Install dependencies
bun run dev            # Start development server
bun run build          # Build for production
bun drizzle-kit studio # Open Drizzle Studio (read-only)
```
