import { z } from 'zod';

// OAuth Schemas
export const JiraOAuthCallbackSchema = z.object({
  code: z.string(),
  state: z.string().optional(),
});

export type JiraOAuthCallbackInput = z.infer<typeof JiraOAuthCallbackSchema>;

// Project Selection Schema
export const SetDefaultProjectSchema = z.object({
  projectId: z.string(),
});

export type SetDefaultProjectInput = z.infer<typeof SetDefaultProjectSchema>;

// Issue Creation Schema
export const CreateJiraIssueSchema = z.object({
  summary: z.string().min(1),
  description: z.string().optional(),
  projectId: z.string().optional(),
  assigneeAccountId: z.string().optional(),
  priorityName: z.string().optional(),
  dueDate: z.string().optional(), // YYYY-MM-DD
  issueTypeName: z.string().optional(),
  parentId: z.string().optional(), // Parent issue ID for sub-tasks
});

export type CreateJiraIssueInput = z.infer<typeof CreateJiraIssueSchema>;

// Jira API Response Types
export interface JiraCloudResource {
  id: string; // cloudId
  url: string; // e.g., "https://myorg.atlassian.net"
  name: string; // site name
  scopes: string[];
  avatarUrl?: string;
}

export interface JiraProject {
  id: string;
  key: string;
  name: string;
  projectTypeKey: string;
  avatarUrls?: Record<string, string>;
}

export interface JiraUser {
  accountId: string;
  emailAddress?: string;
  displayName: string;
  avatarUrls?: Record<string, string>;
  active: boolean;
  accountType?: string;
}

export interface JiraIssue {
  id: string;
  key: string;
  self: string;
  fields: {
    summary: string;
    description?: unknown; // ADF format
    status: JiraIssueStatus;
    priority?: JiraIssuePriority;
    assignee?: JiraUser | null;
    reporter?: JiraUser | null;
    duedate?: string | null;
    created: string;
    updated: string;
    issuetype?: {
      id: string;
      name: string;
      subtask: boolean;
    };
    parent?: {
      id: string;
      key: string;
      fields?: { summary: string };
    };
    project?: {
      id: string;
      key: string;
      name: string;
    };
  };
}

export interface JiraIssueStatus {
  id: string;
  name: string;
  statusCategory: {
    id: number;
    key: string; // 'new' | 'indeterminate' | 'done' | 'undefined'
    name: string;
  };
}

export interface JiraIssuePriority {
  id: string;
  name: string;
}

export interface JiraOAuthTokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  token_type: string;
  scope: string;
}

export interface JiraWorkspaceStatus {
  isConnected: boolean;
  cloudId?: string;
  siteUrl?: string;
  siteName?: string;
  defaultProjectId?: string;
  defaultProjectName?: string;
  installedAt?: Date;
}

export interface JiraUserMatchResult {
  platformUserId: string;
  jiraAccountId: string;
  jiraEmail: string | null;
  jiraDisplayName: string | null;
  confidence: number;
}

export interface JiraWebhookPayload {
  webhookEvent: string;
  timestamp: number;
  issue?: {
    id: string;
    key: string;
    self: string;
    fields: Record<string, unknown>;
  };
  comment?: {
    id: string;
    body: unknown;
    author: { accountId: string; displayName: string };
    created: string;
    updated: string;
  };
  user?: {
    accountId: string;
    displayName: string;
  };
  changelog?: {
    items: Array<{
      field: string;
      fieldtype: string;
      from: string | null;
      fromString: string | null;
      to: string | null;
      toString: string | null;
    }>;
  };
}

// Priority mapping constants
export const TASK_TO_JIRA_PRIORITY: Record<string, string> = {
  URGENT: 'Highest',
  HIGH: 'High',
  MEDIUM: 'Medium',
  LOW: 'Low',
  NONE: 'Lowest',
};

export const JIRA_TO_TASK_PRIORITY: Record<string, string> = {
  Highest: 'URGENT',
  High: 'HIGH',
  Medium: 'MEDIUM',
  Low: 'LOW',
  Lowest: 'NONE',
};
