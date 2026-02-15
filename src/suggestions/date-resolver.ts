/**
 * Date Resolver - Resolves natural language date expressions to ISO timestamps
 *
 * Handles expressions like:
 * - "tomorrow", "today"
 * - "by Friday", "next Monday"
 * - "next week", "end of week"
 * - "end of sprint" (requires sprintEndDate)
 * - "in 2 days", "in a week"
 */

interface DateResolverContext {
  referenceDate?: Date; // Defaults to now
  sprintEndDate?: Date;
  defaultHour?: number; // Default 17 (5 PM)
}

interface ResolvedDate {
  date: Date;
  expression: string;
  confidence: number; // 0-1, how confident we are in the resolution
}

const DAY_NAMES = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
];

/**
 * Resolve a natural language date expression to an actual date
 */
export function resolveDate(
  expression: string,
  context: DateResolverContext = {},
): ResolvedDate | null {
  const {
    referenceDate = new Date(),
    sprintEndDate,
    defaultHour = 17, // 5 PM
  } = context;

  const normalized = expression.toLowerCase().trim();
  const ref = new Date(referenceDate);

  // Today
  if (
    normalized === 'today' ||
    normalized === 'eod' ||
    normalized === 'end of day'
  ) {
    return {
      date: setTime(ref, defaultHour),
      expression,
      confidence: 1.0,
    };
  }

  // Tomorrow
  if (normalized === 'tomorrow') {
    const date = addDays(ref, 1);
    return {
      date: setTime(date, defaultHour),
      expression,
      confidence: 1.0,
    };
  }

  // Next week
  if (normalized === 'next week' || normalized === 'in a week') {
    const date = addDays(ref, 7);
    return {
      date: setTime(date, defaultHour),
      expression,
      confidence: 0.9,
    };
  }

  // End of week (Friday)
  if (
    normalized === 'end of week' ||
    normalized === 'eow' ||
    normalized === 'this week'
  ) {
    const friday = getNextDayOfWeek(ref, 5, false); // 5 = Friday
    return {
      date: setTime(friday, defaultHour),
      expression,
      confidence: 0.9,
    };
  }

  // End of sprint
  if (
    (normalized === 'end of sprint' ||
      normalized === 'sprint end' ||
      normalized === 'by sprint end') &&
    sprintEndDate
  ) {
    return {
      date: setTime(new Date(sprintEndDate), defaultHour),
      expression,
      confidence: 1.0,
    };
  }

  // By [day] or next [day]
  const byDayMatch = normalized.match(/^(?:by |next |this )?(\w+)$/);
  if (byDayMatch) {
    const dayName = byDayMatch[1];
    const dayIndex = DAY_NAMES.indexOf(dayName);
    if (dayIndex !== -1) {
      const includeToday = normalized.startsWith('this ');
      const date = getNextDayOfWeek(ref, dayIndex, !includeToday);
      return {
        date: setTime(date, defaultHour),
        expression,
        confidence: 0.95,
      };
    }
  }

  // In X days/weeks
  const inXDaysMatch = normalized.match(/^in (\d+) days?$/);
  if (inXDaysMatch) {
    const days = parseInt(inXDaysMatch[1], 10);
    const date = addDays(ref, days);
    return {
      date: setTime(date, defaultHour),
      expression,
      confidence: 1.0,
    };
  }

  const inXWeeksMatch = normalized.match(/^in (\d+) weeks?$/);
  if (inXWeeksMatch) {
    const weeks = parseInt(inXWeeksMatch[1], 10);
    const date = addDays(ref, weeks * 7);
    return {
      date: setTime(date, defaultHour),
      expression,
      confidence: 1.0,
    };
  }

  // Next standup (assume tomorrow if weekday, Monday if Friday)
  if (normalized === 'next standup' || normalized === 'standup') {
    const dayOfWeek = ref.getDay();
    let daysToAdd = 1;
    if (dayOfWeek === 5) daysToAdd = 3; // Friday -> Monday
    if (dayOfWeek === 6) daysToAdd = 2; // Saturday -> Monday
    const date = addDays(ref, daysToAdd);
    return {
      date: setTime(date, 10), // 10 AM for standup
      expression,
      confidence: 0.8,
    };
  }

  // Month end
  if (normalized === 'end of month' || normalized === 'eom') {
    const date = new Date(ref.getFullYear(), ref.getMonth() + 1, 0);
    return {
      date: setTime(date, defaultHour),
      expression,
      confidence: 0.9,
    };
  }

  // ASAP / urgent - today
  if (
    normalized === 'asap' ||
    normalized === 'urgent' ||
    normalized === 'immediately'
  ) {
    return {
      date: setTime(ref, defaultHour),
      expression,
      confidence: 0.85,
    };
  }

  return null;
}

/**
 * Extract date expressions from text and resolve them
 */
export function extractAndResolveDates(
  text: string,
  context: DateResolverContext = {},
): ResolvedDate[] {
  const patterns = [
    /\b(by (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b/gi,
    /\b(next (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b/gi,
    /\b(this (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b/gi,
    /\b(tomorrow)\b/gi,
    /\b(end of (?:week|sprint|day|month))\b/gi,
    /\b(next (?:week|standup))\b/gi,
    /\b(in \d+ (?:days?|weeks?))\b/gi,
    /\b(asap|eod|eow|eom)\b/gi,
  ];

  const found: string[] = [];
  for (const pattern of patterns) {
    const matches = text.match(pattern);
    if (matches) {
      found.push(...matches);
    }
  }

  // Deduplicate
  const unique = [...new Set(found.map((f) => f.toLowerCase()))];

  return unique
    .map((expr) => resolveDate(expr, context))
    .filter((r): r is ResolvedDate => r !== null);
}

// Helper functions

function addDays(date: Date, days: number): Date {
  const result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
}

function setTime(date: Date, hour: number): Date {
  const result = new Date(date);
  result.setHours(hour, 0, 0, 0);
  return result;
}

function getNextDayOfWeek(
  date: Date,
  targetDay: number,
  excludeToday: boolean,
): Date {
  const result = new Date(date);
  const currentDay = result.getDay();
  let daysUntilTarget = targetDay - currentDay;

  if (daysUntilTarget < 0 || (daysUntilTarget === 0 && excludeToday)) {
    daysUntilTarget += 7;
  }

  result.setDate(result.getDate() + daysUntilTarget);
  return result;
}
