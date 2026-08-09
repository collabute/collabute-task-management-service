import { pgTable, text, timestamp, boolean, jsonb } from 'drizzle-orm/pg-core';

/** Read-only mirror of gateway organization_settings (schema owned by gateway). */
export const organizationSettings = pgTable('organization_settings', {
  id: text('id').primaryKey(),
  organizationId: text('organization_id').notNull(),
  displayName: text('display_name'),
  timezone: text('timezone'),
  allowMemberInvites: boolean('allow_member_invites').notNull(),
  requireAdminApproval: boolean('require_admin_approval').notNull(),
  meetingAutoShareMode: text('meeting_auto_share_mode').notNull(),
  meetingAutoShareUserIds: jsonb('meeting_auto_share_user_ids').$type<string[]>().notNull(),
  defaultTaskDestination: text('default_task_destination')
    .$type<'COLLABUTE' | 'LINEAR' | 'JIRA'>()
    .notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
});
