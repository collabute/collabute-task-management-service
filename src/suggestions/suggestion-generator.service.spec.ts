jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'mock_cuid',
  init: () => () => 'mock_cuid',
  getConstants: () => ({}),
  isCuid: () => true,
}));

let SuggestionGeneratorService: typeof import('./suggestion-generator.service').SuggestionGeneratorService;

describe('SuggestionGeneratorService post-processing', () => {
  beforeAll(async () => {
    ({ SuggestionGeneratorService } = await import('./suggestion-generator.service'));
  });

  it('resolves fuzzy month due-date expressions with the shared resolver', () => {
    const service = new SuggestionGeneratorService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const postProcessSuggestions = (
      service as unknown as {
        postProcessSuggestions: (
          suggestions: Array<{
            type: string;
            title: string;
            description: string;
            confidence: number;
            sourceContext: string;
            rawDueDateExpression?: string;
          }>,
          input: {
            meetingId: string;
            organizationId: string;
            userId: string;
            transcriptSummary: string;
            meetingStartTime: Date;
          },
        ) => Array<{ suggestedDueDate?: string }>;
      }
    ).postProcessSuggestions.bind(service);

    const processed = postProcessSuggestions(
      [
        {
          type: 'CREATE_TASK',
          title: 'Follow up',
          description: 'AI suggested task',
          confidence: 0.82,
          sourceContext: 'Let us do this by mid-April.',
          rawDueDateExpression: 'mid-April 2026',
        },
      ],
      {
        meetingId: 'meeting_123',
        organizationId: 'org_123',
        userId: 'user_123',
        transcriptSummary: 'Do this by mid-April.',
        meetingStartTime: new Date('2026-03-25T09:00:00.000Z'),
      },
    );

    expect(processed[0].suggestedDueDate).toBeDefined();
    const resolvedDueDate = processed[0].suggestedDueDate;
    if (!resolvedDueDate) {
      throw new Error('Expected suggestedDueDate to be defined');
    }

    expect(new Date(resolvedDueDate).getFullYear()).toBe(2026);
    expect(new Date(resolvedDueDate).getMonth()).toBe(3);
    expect(new Date(resolvedDueDate).getDate()).toBe(15);
  });
});
