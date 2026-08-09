// Normalized task model for multi-provider support
// All providers map their data to/from this format

export type TaskProviderType = 'LINEAR' | 'JIRA' | 'ASANA' | 'MONDAY' | 'COLLABUTE';

export type NormalizedTaskStatus =
  | 'BACKLOG'
  | 'TODO'
  | 'IN_PROGRESS'
  | 'IN_REVIEW'
  | 'DONE'
  | 'CANCELLED';

export type NormalizedTaskPriority = 'NONE' | 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';

export interface NormalizedTask {
  id: string; // Internal cache ID
  externalId: string; // Provider-specific ID
  externalKey: string; // Human-readable key (e.g., "ENG-123")
  externalUrl: string;

  title: string;
  description: string | null;

  status: NormalizedTaskStatus;
  priority: NormalizedTaskPriority;

  // User mappings
  assigneeUserId: string | null; // Platform user ID (if mapped)
  assigneeExternalId: string | null; // Provider user ID
  assigneeName: string | null; // Display name from provider
  assigneeAvatarUrl: string | null; // Avatar URL from provider
  reporterExternalId: string | null;

  dueDate: Date | null;

  projectId?: string;
  projectName?: string;

  // Provider-specific metadata
  providerMetadata: Record<string, unknown>;

  // Timestamps
  externalCreatedAt: Date;
  externalUpdatedAt: Date;
  lastSyncedAt: Date;

  // Sync info
  syncDirection: 'inbound' | 'outbound' | 'bidirectional';
}

export interface CreateTaskInput {
  title: string;
  description?: string;
  priority?: NormalizedTaskPriority;
  assigneeExternalId?: string;
  assigneeUserId?: string;
  dueDate?: Date;
  projectId?: string; // Linear team, Jira project, etc. (required for some providers)
}

export interface UpdateTaskInput {
  title?: string;
  description?: string;
  status?: NormalizedTaskStatus;
  priority?: NormalizedTaskPriority;
  assigneeExternalId?: string;
  dueDate?: Date | null;
}

export interface ListTasksOptions {
  projectId?: string;
  statuses?: NormalizedTaskStatus[];
  assigneeExternalId?: string;
  cursor?: string;
  limit?: number;
}

export interface SearchOptions {
  projectId?: string;
  limit?: number;
}

export interface PaginatedResult<T> {
  items: T[];
  hasMore: boolean;
  cursor?: string;
  total?: number;
}

export interface ProviderUser {
  externalId: string;
  email: string | null;
  displayName: string;
  avatarUrl?: string;
  active: boolean;
}

export interface ProviderProject {
  externalId: string;
  name: string;
  key: string; // "ENG", "PROJ", etc.
}

export type WebhookEventType =
  | 'issue.created'
  | 'issue.updated'
  | 'issue.deleted'
  | 'comment.created'
  | 'comment.updated';

export interface WebhookEvent {
  type: WebhookEventType;
  externalId: string;
  externalKey?: string;
  data: Record<string, unknown>;
  timestamp: Date;
}

export interface ProviderConnectionConfig {
  organizationId: string;
  connectionId: string;
  accessToken: string;
  refreshToken?: string;
  tokenExpiresAt?: Date;
  webhookSecret?: string;
  /** Provider-specific workspace ID (e.g., Jira cloudId, Linear org ID) */
  providerWorkspaceId?: string;
}
