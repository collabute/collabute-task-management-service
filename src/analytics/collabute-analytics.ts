import { PosthogAnalyticsService } from '../ai';

export const TASK_ANALYTICS_EVENTS = {
  WORKFLOW_STARTED: 'Workflow_Started',
  WORKFLOW_COMPLETED: 'Workflow_Completed',
  WORKFLOW_FAILED: 'Workflow_Failed',
  NOTIFICATION_TICKETS_READY: 'Notification_Tickets_Ready',
} as const;

export type TaskAnalyticsEvent = (typeof TASK_ANALYTICS_EVENTS)[keyof typeof TASK_ANALYTICS_EVENTS];

type TrackTaskEventInput = {
  event: TaskAnalyticsEvent;
  distinctId?: string;
  organizationId?: string | null;
  traceId?: string;
  properties?: Record<string, unknown>;
};

export function trackTaskEvent(
  analytics: PosthogAnalyticsService | undefined,
  input: TrackTaskEventInput,
): void {
  if (!analytics) {
    return;
  }

  analytics.captureEvent(
    input.event,
    {
      distinctId: input.distinctId ?? 'system',
      traceId: input.traceId ?? `${input.event.toLowerCase()}_${Date.now()}`,
      groups: input.organizationId ? { organization: input.organizationId } : undefined,
    },
    {
      ...(input.organizationId ? { organizationId: input.organizationId } : {}),
      ...input.properties,
    },
  );
}
