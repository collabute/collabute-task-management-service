import {
  TaskProviderType,
  NormalizedTask,
  NormalizedTaskStatus,
  NormalizedTaskPriority,
  CreateTaskInput,
  UpdateTaskInput,
  ListTasksOptions,
  SearchOptions,
  PaginatedResult,
  ProviderUser,
  ProviderProject,
  WebhookEvent,
  ProviderConnectionConfig,
} from './normalized-task.types';

/**
 * Interface that all task providers must implement.
 * Enables multi-provider support (Linear, Jira, Asana, etc.)
 */
export interface TaskProvider {
  readonly providerType: TaskProviderType;

  /**
   * Initialize the provider with connection config.
   * Called before any operations.
   */
  initialize(config: ProviderConnectionConfig): Promise<void>;

  // ============ CRUD Operations ============

  /**
   * Create a new task in the provider.
   */
  createTask(input: CreateTaskInput): Promise<NormalizedTask>;

  /**
   * Update an existing task.
   */
  updateTask(
    externalId: string,
    updates: UpdateTaskInput,
  ): Promise<NormalizedTask>;

  /**
   * Delete a task (soft delete if supported).
   */
  deleteTask(externalId: string): Promise<void>;

  /**
   * Get a single task by external ID.
   */
  getTask(externalId: string): Promise<NormalizedTask | null>;

  // ============ Bulk Operations ============

  /**
   * List tasks with filtering and pagination.
   */
  listTasks(
    options: ListTasksOptions,
  ): Promise<PaginatedResult<NormalizedTask>>;

  /**
   * Search tasks by text query.
   */
  searchTasks(
    query: string,
    options?: SearchOptions,
  ): Promise<NormalizedTask[]>;

  /**
   * Get tasks updated since a given timestamp (for incremental sync).
   */
  getTasksSince(since: Date, projectId?: string): Promise<NormalizedTask[]>;

  // ============ User Operations ============

  /**
   * Get all users from the provider workspace.
   */
  getUsers(projectId?: string): Promise<ProviderUser[]>;

  // ============ Project/Team Operations ============

  /**
   * Get all projects/teams from the provider.
   */
  getProjects(): Promise<ProviderProject[]>;

  // ============ Webhook Operations ============

  /**
   * Verify webhook signature from the provider.
   */
  verifyWebhookSignature(payload: string, signature: string): boolean;

  /**
   * Parse webhook payload into normalized event.
   */
  parseWebhookPayload(payload: unknown): WebhookEvent;

  // ============ Status/Priority Mapping ============

  /**
   * Map normalized status to provider-specific status.
   */
  mapStatusToProvider(status: NormalizedTaskStatus): string;

  /**
   * Map provider status to normalized status.
   */
  mapStatusFromProvider(providerStatus: string): NormalizedTaskStatus;

  /**
   * Map normalized priority to provider-specific priority.
   */
  mapPriorityToProvider(priority: NormalizedTaskPriority): number | string;

  /**
   * Map provider priority to normalized priority.
   */
  mapPriorityFromProvider(
    providerPriority: number | string,
  ): NormalizedTaskPriority;
}

/**
 * Factory for creating provider instances.
 */
export interface TaskProviderFactory {
  /**
   * Get or create a provider instance for the given organization.
   */
  getProvider(
    providerType: TaskProviderType,
    config: ProviderConnectionConfig,
  ): Promise<TaskProvider>;

  /**
   * Check if a provider type is supported.
   */
  isSupported(providerType: TaskProviderType): boolean;

  /**
   * Clear cached provider instance.
   */
  clearCache(organizationId: string, providerType: TaskProviderType): void;
}
