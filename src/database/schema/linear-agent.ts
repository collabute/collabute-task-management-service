import {
  boolean,
  index,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';
import { createId } from './utils';

// Agent session status enum
export const linearAgentSessionStatusEnum = pgEnum('LinearAgentSessionStatus', [
  'ACTIVE',
  'COMPLETED',
  'ERROR',
  'AWAITING_INPUT',
]);

export type LinearAgentSessionStatus =
  (typeof linearAgentSessionStatusEnum.enumValues)[number];

/**
 * Linear Agent installations per organization.
 * When an admin installs the Collabute agent in their Linear workspace,
 * we store the OAuth credentials and agent metadata here.
 */
export const linearAgentInstallations = pgTable(
  'linear_agent_installations',
  {
    id: text('id').primaryKey().$defaultFn(createId),

    // Collabute organization that installed the agent
    organizationId: text('organization_id').notNull(),

    // Linear app user ID (the agent's identity in the workspace)
    linearAppUserId: text('linear_app_user_id').notNull(),

    // Linear organization info
    linearOrganizationId: text('linear_organization_id').notNull(),
    linearOrganizationName: text('linear_organization_name'),

    // OAuth access token (encrypted)
    accessToken: text('access_token').notNull(),

    // Webhook secret for signature verification
    webhookSecret: text('webhook_secret'),

    // Teams the agent has access to
    teamIds: jsonb('team_ids').$type<string[]>().default([]),

    // Installation status
    isActive: boolean('is_active').notNull().default(true),

    // Who installed the agent
    installerUserId: text('installer_user_id'),

    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index('linear_agent_installations_org_id_idx').on(table.organizationId),
    index('linear_agent_installations_linear_org_id_idx').on(
      table.linearOrganizationId,
    ),
    index('linear_agent_installations_app_user_id_idx').on(
      table.linearAppUserId,
    ),
  ],
);

/**
 * Linear Agent sessions track individual agent interactions.
 * Each session represents a delegation or @mention that triggered the agent.
 */
export const linearAgentSessions = pgTable(
  'linear_agent_sessions',
  {
    id: text('id').primaryKey().$defaultFn(createId),

    // Linear session ID from the webhook
    linearSessionId: text('linear_session_id').notNull().unique(),

    // Installation reference
    installationId: text('installation_id').notNull(),

    // Issue context
    linearIssueId: text('linear_issue_id'),
    linearIssueIdentifier: text('linear_issue_identifier'), // e.g., "ENG-123"
    linearIssueTitle: text('linear_issue_title'),

    // Session status
    status: linearAgentSessionStatusEnum('status').notNull().default('ACTIVE'),

    // Links to chat conversation for history
    conversationId: text('conversation_id'),

    // Error tracking
    errorMessage: text('error_message'),

    // Timestamps
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (table) => [
    index('linear_agent_sessions_installation_id_idx').on(table.installationId),
    index('linear_agent_sessions_linear_session_id_idx').on(
      table.linearSessionId,
    ),
    index('linear_agent_sessions_status_idx').on(table.status),
    index('linear_agent_sessions_issue_id_idx').on(table.linearIssueId),
  ],
);

// TypeScript types for the tables
export type LinearAgentInstallation =
  typeof linearAgentInstallations.$inferSelect;
export type NewLinearAgentInstallation =
  typeof linearAgentInstallations.$inferInsert;
export type LinearAgentSession = typeof linearAgentSessions.$inferSelect;
export type NewLinearAgentSession = typeof linearAgentSessions.$inferInsert;
