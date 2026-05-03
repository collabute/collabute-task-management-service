import { z } from 'zod';

// Webhook Payload
export interface LinearWebhookPayload {
  action: string;
  type: string;
  data: Record<string, unknown>;
  createdAt: string;
  organizationId?: string;
  webhookId?: string;
  // For OAuth events
  userId?: string;
  appUserId?: string;
}

// OAuth Schemas
export const LinearOAuthCallbackSchema = z.object({
  code: z.string(),
  state: z.string().optional(),
});

export type LinearOAuthCallbackInput = z.infer<typeof LinearOAuthCallbackSchema>;

// Team Selection Schema
export const SetDefaultTeamSchema = z.object({
  teamId: z.string(),
});

export type SetDefaultTeamInput = z.infer<typeof SetDefaultTeamSchema>;

// Issue Creation Schema
export const CreateLinearIssueSchema = z.object({
  title: z.string().min(1),
  description: z.string().optional(),
  teamId: z.string().optional(),
  assigneeId: z.string().optional(),
  priority: z.number().min(0).max(4).optional(),
  dueDate: z.string().datetime().optional(),
  stateId: z.string().optional(), // Linear workflow state ID
});

export type CreateLinearIssueInput = z.infer<typeof CreateLinearIssueSchema>;

// Sync Task Schema
export const SyncTaskToLinearSchema = z.object({
  teamId: z.string().optional(),
});

export type SyncTaskToLinearInput = z.infer<typeof SyncTaskToLinearSchema>;

// Linear API Response Types
export interface LinearViewer {
  id: string;
  name: string;
  email: string;
}

export interface LinearTeam {
  id: string;
  name: string;
  key: string;
}

export interface LinearUser {
  id: string;
  name: string;
  email: string;
  displayName?: string;
  avatarUrl?: string;
  active: boolean;
}

export interface LinearTeamMember {
  linearUserId: string;
  displayName: string;
  email?: string;
  platformUserId?: string;
}

export interface LinearIssue {
  id: string;
  identifier: string;
  title: string;
  description?: string;
  url: string;
  priority: number;
  state: { id: string; name: string };
  assignee?: LinearUser;
  createdAt: string;
}

export interface LinearOrganization {
  id: string;
  name: string;
  urlKey: string;
}

export interface LinearOAuthTokenResponse {
  access_token: string;
  token_type: string;
  expires_in?: number;
  scope?: string;
}

/**
 * Workspace connection status.
 * Note: OAuth is now handled by the gateway. This type is used by
 * LinearApiService.getWorkspaceStatus() for status checks.
 */
export interface LinearWorkspaceStatus {
  isConnected: boolean;
  organizationName?: string;
  defaultTeamId?: string;
  defaultTeamName?: string;
  installedAt?: Date;
}

export interface LinearIssueSyncResult {
  taskId: string;
  linearIssueId: string;
  linearIssueKey: string;
  linearIssueUrl: string;
  syncStatus: 'PENDING' | 'SYNCED' | 'FAILED';
}

export interface LinearUserMatchResult {
  platformUserId: string;
  linearUserId: string;
  linearEmail: string | null;
  linearDisplayName: string | null;
  confidence: number;
}

export const LinearGraphQLErrorSchema = z.object({
  message: z.string(),
  extensions: z.object({ code: z.string().optional() }).optional(),
});

export const LinearGraphQLResponseSchema = z.object({
  data: z.unknown().optional(),
  errors: z.array(LinearGraphQLErrorSchema).optional(),
});

export interface LinearGraphQLResponse<T> {
  data?: T;
  errors?: Array<{ message: string; extensions?: { code?: string } }>;
}

export interface ViewerQueryResponse {
  viewer: LinearViewer & { organization: LinearOrganization };
}

export interface TeamsQueryResponse {
  teams: { nodes: LinearTeam[] };
}

export interface TeamMembersQueryResponse {
  team: { members: { nodes: LinearUser[] } };
}

export interface IssueCreateMutationResponse {
  issueCreate: { success: boolean; issue?: LinearIssue };
}

export interface IssueUpdateMutationResponse {
  issueUpdate: { success: boolean; issue?: LinearIssue };
}

export const TASK_TO_LINEAR_PRIORITY: Record<string, number> = {
  URGENT: 1,
  HIGH: 2,
  MEDIUM: 3,
  LOW: 4,
};

export const LINEAR_TO_TASK_PRIORITY: Record<number, string> = {
  0: 'MEDIUM',
  1: 'URGENT',
  2: 'HIGH',
  3: 'MEDIUM',
  4: 'LOW',
};
