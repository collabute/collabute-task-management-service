import { index, pgTable, text, timestamp, unique } from 'drizzle-orm/pg-core';
import { createId } from './utils';

// Jira cloud site connection per organization
export const jiraSites = pgTable(
  'jira_sites',
  {
    id: text('id').primaryKey().$defaultFn(createId),

    // Jira cloud site info
    jiraCloudId: text('jira_cloud_id').notNull(),
    jiraSiteUrl: text('jira_site_url'), // e.g., "https://myorg.atlassian.net"
    jiraSiteName: text('jira_site_name'),

    // Default project for issue creation
    defaultProjectId: text('default_project_id'),
    defaultProjectName: text('default_project_name'),

    // Who installed the integration
    installerUserId: text('installer_user_id'),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),

    // One site per organization
    organizationId: text('organization_id').notNull().unique(),
  },
  (table) => [
    index('jira_sites_org_id_idx').on(table.organizationId),
    index('jira_sites_cloud_id_idx').on(table.jiraCloudId),
  ],
);

// Cache of Jira projects for the site
export const jiraProjects = pgTable(
  'jira_projects',
  {
    id: text('id').primaryKey().$defaultFn(createId),

    // Jira project info
    jiraProjectId: text('jira_project_id').notNull(),
    jiraProjectName: text('jira_project_name').notNull(),
    jiraProjectKey: text('jira_project_key').notNull(), // e.g., "PROJ"

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),

    // Foreign key
    siteId: text('site_id').notNull(),
  },
  (table) => [
    index('jira_projects_site_id_idx').on(table.siteId),
    unique('jira_projects_project_site_unique').on(table.jiraProjectId, table.siteId),
  ],
);
