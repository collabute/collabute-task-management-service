import { TaskAiService } from './task-ai.service';

describe('TaskAiService integration context helpers', () => {
  const service = Object.create(TaskAiService.prototype) as {
    createNotConnectedResponse: (
      type: string,
      providerType?: 'LINEAR' | 'JIRA',
    ) => Record<string, unknown>;
    buildProviderMentionGuidance: (mentions?: string[]) => string;
  };

  it('returns a Jira-specific connect prompt when the request surface is Jira', () => {
    expect(service.createNotConnectedResponse('task_preview', 'JIRA')).toMatchObject({
      type: 'connect_prompt',
      integrationType: 'jira',
      integrationName: 'Jira',
      toolName: 'task_preview',
      message: 'Connect Jira to continue.',
    });
  });

  it('turns provider mentions into prompt guidance instead of silently ignoring them', () => {
    expect(service.buildProviderMentionGuidance(['posthog', 'linear'])).toContain(
      'PostHog, Linear',
    );
  });
});
