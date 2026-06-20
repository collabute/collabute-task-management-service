const BLOCKER_LANGUAGE_PATTERN =
  /\b(blocked|blocker|stuck|waiting on|dependency|cannot|can't)\b/i;

export interface BlockerTaskText {
  externalKey: string;
  title: string;
  description?: string | null;
  status: string;
}

export function taskTextHasBlockerLanguage(task: BlockerTaskText): boolean {
  const text = `${task.externalKey} ${task.title} ${task.description ?? ''} ${task.status}`;
  return BLOCKER_LANGUAGE_PATTERN.test(text);
}

/** Publish only when blocker language newly appears (not on every sync/update). */
export function shouldPublishBlockerTransition(
  previous: BlockerTaskText | null | undefined,
  current: BlockerTaskText,
): boolean {
  if (!taskTextHasBlockerLanguage(current)) {
    return false;
  }

  if (!previous) {
    return true;
  }

  return !taskTextHasBlockerLanguage(previous);
}
