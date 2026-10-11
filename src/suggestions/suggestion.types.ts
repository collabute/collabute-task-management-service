import type {
  SuggestionType,
  SuggestionStatus,
  TaskProviderType,
  NormalizedTaskPriority,
} from '../database/schema';

// Confidence scoring breakdown (Phase 1)
export interface ConfidenceFactors {
  explicitAssignment: number; // 0-1: "John, can you..." = high
  agreementSignals: number; // 0-1: "sounds good", "agreed"
  negationSignals: number; // 0-1: "actually, let's not" = low
  actionLanguageStrength: number; // 0-1: "we need to" vs "we could"
  specificity: number; // 0-1: Has clear deliverable
}

// Meeting participant context for assignee matching
export interface MeetingParticipantContext {
  displayName: string;
  email?: string;
  platformUserId?: string; // Internal user ID if known
}

// Linear team member for assignee resolution
export interface LinearTeamMember {
  linearUserId: string;
  displayName: string;
  email?: string;
  platformUserId?: string; // Internal user ID if linked
}

// Transcript segment with timing for context enrichment
export interface TranscriptSegment {
  id?: string;
  text: string;
  startTime: number; // seconds from meeting start
  endTime?: number;
  speakerLabel?: string;
  speakerName?: string;
}

// Inferred label from transcript analysis
export interface InferredLabel {
  type: 'task_type' | 'component' | 'area' | 'custom';
  value: string;
  confidence: number;
}

// Duplicate detection result
export interface DuplicateIndicator {
  likelyDuplicate: boolean;
  matchingIssueKey?: string;
  matchingIssueId?: string;
  similarityScore: number;
  recommendation: 'create' | 'update' | 'skip';
}

export interface GenerateSuggestionsInput {
  meetingId: string;
  organizationId: string;
  userId: string;
  transcriptSummary: string;
  actionItems?: string[];
  existingTasks?: ExistingTaskContext[];
  connectionId?: string;
  providerType?: TaskProviderType;
  targetProjectId?: string;

  // Phase 1: Enhanced context
  participants?: MeetingParticipantContext[];
  linearTeamMembers?: LinearTeamMember[];
  transcriptSegments?: TranscriptSegment[];
  meetingStartTime?: Date;
  sprintEndDate?: Date; // For "end of sprint" date resolution
}

export interface ExistingTaskContext {
  id: string;
  externalId: string;
  externalKey: string;
  title: string;
  description?: string;
  status: string;
  priority: string;
}

export interface AISuggestion {
  type: SuggestionType;
  title: string;
  description: string;
  confidence: number;
  sourceContext: string;

  // For CREATE_TASK
  suggestedTitle?: string;
  suggestedDescription?: string;
  suggestedPriority?: NormalizedTaskPriority;
  suggestedDueDate?: string; // ISO date string

  // For UPDATE operations
  targetExternalTaskId?: string;
  proposedChanges?: Array<{
    field: string;
    oldValue: unknown;
    newValue: unknown;
  }>;

  // Phase 1: Enhanced AI outputs
  confidenceFactors?: ConfidenceFactors;
  suggestedAssigneeName?: string; // Raw name from transcript
  rawDueDateExpression?: string; // Raw expression like "by Friday"
  duplicateIndicator?: DuplicateIndicator;

  // Phase 2: Contextual enrichment
  relatedIssueKeys?: string[]; // Mentioned issue keys like "ENG-123"
  inferredLabels?: InferredLabel[];
  speakerAttribution?: string; // Who mentioned this task
  timestampContext?: number; // When in meeting this was mentioned
}

export interface SuggestionExecutionResult {
  success: boolean;
  /** Internal external_tasks.id used by Collabute detail routes. */
  internalTaskId?: string;
  /** Provider-owned task identifier (for example, a Linear issue UUID). */
  externalTaskId?: string;
  externalTaskKey?: string;
  externalTaskUrl?: string;
  error?: string;
}

export interface ApproveSuggestionInput {
  suggestionId: string;
  userId: string;
  organizationId: string;
  modifications?: {
    title?: string;
    description?: string;
    priority?: NormalizedTaskPriority;
    dueDate?: Date;
    assigneeId?: string;
  };
}

export interface RejectSuggestionInput {
  suggestionId: string;
  userId: string;
  organizationId: string;
  reason?: string;
}

export interface ModifySuggestionInput {
  suggestionId: string;
  userId: string;
  organizationId: string;
  prompt: string;
}

export interface AssigneeNotInLinearClarification {
  type: 'assignee_not_in_linear';
  requestedName: string;
  message: string;
}

export type ModifySuggestionResult =
  | { suggestion: SuggestionWithDetails; clarification?: undefined }
  | {
      suggestion: SuggestionWithDetails;
      clarification: AssigneeNotInLinearClarification;
    };

export interface ListSuggestionsInput {
  organizationId: string;
  userId?: string;
  status?: SuggestionStatus;
  meetingId?: string;
  limit?: number;
  offset?: number;
}

export interface SuggestionWithDetails {
  id: string;
  type: SuggestionType;
  status: SuggestionStatus;
  title: string;
  description: string | null;
  confidence: number;
  sourceType: string;
  sourceMeetingId: string | null;
  sourceContext: string | null;
  sourceSegmentId: string | null;
  sourceStartTime: number | null;
  sourceEndTime: number | null;
  suggestedTitle: string | null;
  suggestedDescription: string | null;
  suggestedPriority: NormalizedTaskPriority | null;
  suggestedDueDate: Date | null;
  targetExternalTaskId: string | null;
  proposedChanges: Array<{
    field: string;
    oldValue: unknown;
    newValue: unknown;
  }> | null;
  providerType: TaskProviderType | null;
  connectionId: string | null;
  targetProjectId: string | null;
  expiresAt: Date | null;
  createdAt: Date;

  // Phase 1: Enhanced fields
  confidenceFactors: ConfidenceFactors | null;
  suggestedAssigneeLinearId: string | null;
  suggestedAssigneeName: string | null;
  rawDueDateExpression: string | null;
  lastModifiedAt: Date | null;
  lastModificationPrompt: string | null;
  revisionCount: number;
  duplicateOf: string | null;
  duplicateIndicator: DuplicateIndicator | null;

  // Phase 2: Contextual enrichment
  relatedExternalTaskIds: string[] | null;
  relatedExternalTaskKeys: string[] | null;
  inferredLabels: InferredLabel[] | null;

  // Phase 2: Triage metadata
  triageTier: 'critical' | 'should-do' | 'nice-to-have' | null;
  triageReason: string | null;
  triageScore: number | null;
  triagedAt: Date | null;
}

// Feedback record for preference learning (Phase 3)
export interface SuggestionFeedbackRecord {
  suggestionId: string;
  originalTitle: string | null;
  originalDescription: string | null;
  originalPriority: NormalizedTaskPriority | null;
  originalDueDate: Date | null;
  originalConfidence: number | null;
  originalAssigneeName: string | null;
  finalTitle: string | null;
  finalDescription: string | null;
  finalPriority: NormalizedTaskPriority | null;
  finalDueDate: Date | null;
  finalAssigneeId: string | null;
  titleModified: boolean;
  descriptionModified: boolean;
  priorityModified: boolean;
  dueDateModified: boolean;
  assigneeModified: boolean;
  action: 'approved' | 'rejected';
  userId: string;
  organizationId: string;
}

// Learned preferences from feedback analysis
export interface LearnedPreferences {
  priorityBias?: {
    direction: 'increase' | 'decrease';
    factor: number; // 0-1, how often user changes priority
  };
  titlePatterns?: {
    prefersVerbStart: boolean;
    averageLength: number;
  };
  dueDatePatterns?: {
    prefersSameDayDeadlines: boolean;
    prefersWeekEndDeadlines: boolean;
  };
  assigneePatterns?: {
    prefersSelfAssignment: boolean;
    frequentAssignees: string[];
  };
}
