import {
  shouldPublishBlockerTransition,
  taskTextHasBlockerLanguage,
} from './blocker-signal.util';

describe('blocker-signal.util', () => {
  it('detects blocker language in task text', () => {
    expect(
      taskTextHasBlockerLanguage({
        externalKey: 'ENG-1',
        title: 'Blocked on dependency',
        description: null,
        status: 'In Progress',
      }),
    ).toBe(true);
  });

  it('publishes on first transition into blocker state', () => {
    expect(
      shouldPublishBlockerTransition(null, {
        externalKey: 'ENG-2',
        title: 'Waiting on API',
        description: null,
        status: 'Todo',
      }),
    ).toBe(true);
  });

  it('skips republish when blocker language was already present', () => {
    const previous = {
      externalKey: 'ENG-3',
      title: 'Blocked by infra',
      description: null,
      status: 'In Progress',
    };

    expect(
      shouldPublishBlockerTransition(previous, {
        ...previous,
        title: 'Blocked by infra (updated)',
      }),
    ).toBe(false);
  });
});
