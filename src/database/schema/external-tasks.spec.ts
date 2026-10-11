import { externalTasks } from './external-tasks';

describe('externalTasks schema — due-date reminder dedupe columns', () => {
  it('has dueSoonReminderSentAt and overdueReminderSentAt columns', () => {
    expect(Object.keys(externalTasks)).toEqual(
      expect.arrayContaining(['dueSoonReminderSentAt', 'overdueReminderSentAt']),
    );
  });
});

describe('externalTasks schema — meeting trail source columns', () => {
  it('declares where a ticket came from', () => {
    expect(Object.keys(externalTasks)).toEqual(
      expect.arrayContaining([
        'sourceMeetingId',
        'sourceSuggestionId',
        'sourceActionId',
        'sourceSegmentId',
        'sourceStartTime',
      ]),
    );
  });
});
