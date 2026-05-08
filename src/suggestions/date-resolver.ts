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

const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTH_NAMES = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];
const MONTH_REGEX =
  'january|february|march|april|may|june|july|august|september|october|november|december';
const FUZZY_MONTH_DAY: Record<'early' | 'beginning' | 'mid' | 'middle' | 'late', number> = {
  early: 7,
  beginning: 7,
  mid: 15,
  middle: 15,
  late: 24,
};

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

  const normalized = expression.toLowerCase().trim().replace(/[-–—]+/g, ' ');
  const ref = new Date(referenceDate);

  // Today
  if (normalized === 'today' || normalized === 'eod' || normalized === 'end of day') {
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
  if (normalized === 'end of week' || normalized === 'eow' || normalized === 'this week') {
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

  const fuzzyMonthMatch =
    normalized.match(
      new RegExp(`^(early|mid|late)\\s+(${MONTH_REGEX})(?:\\s+(\\d{4}))?$`),
    ) ??
    normalized.match(
      new RegExp(`^(beginning|middle|end)\\s+of\\s+(${MONTH_REGEX})(?:\\s+(\\d{4}))?$`),
    );

  if (fuzzyMonthMatch) {
    const qualifier = fuzzyMonthMatch[1] as keyof typeof FUZZY_MONTH_DAY | 'end';
    const monthName = fuzzyMonthMatch[2];
    const monthIndex = MONTH_NAMES.indexOf(monthName);
    const explicitYear = fuzzyMonthMatch[3] ? parseInt(fuzzyMonthMatch[3], 10) : null;

    if (monthIndex !== -1) {
      const day =
        qualifier === 'end'
          ? getLastDayOfMonth(resolveMonthYear(ref, monthIndex, getLastDayOfMonth(ref, monthIndex), explicitYear), monthIndex)
          : FUZZY_MONTH_DAY[qualifier];
      const year = resolveMonthYear(ref, monthIndex, day, explicitYear);
      const date = new Date(year, monthIndex, day);

      return {
        date: setTime(date, defaultHour),
        expression,
        confidence: explicitYear ? 0.95 : 0.9,
      };
    }
  }

  // ASAP / urgent - today
  if (normalized === 'asap' || normalized === 'urgent' || normalized === 'immediately') {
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
    new RegExp(`\\b(?:early|mid|late)[-\\s](?:${MONTH_REGEX})(?:\\s+\\d{4})?\\b`, 'gi'),
    new RegExp(`\\b(?:beginning|middle|end) of (?:${MONTH_REGEX})(?:\\s+\\d{4})?\\b`, 'gi'),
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

function getNextDayOfWeek(date: Date, targetDay: number, excludeToday: boolean): Date {
  const result = new Date(date);
  const currentDay = result.getDay();
  let daysUntilTarget = targetDay - currentDay;

  if (daysUntilTarget < 0 || (daysUntilTarget === 0 && excludeToday)) {
    daysUntilTarget += 7;
  }

  result.setDate(result.getDate() + daysUntilTarget);
  return result;
}

function getLastDayOfMonth(yearOrDate: number | Date, monthIndex: number): number {
  if (yearOrDate instanceof Date) {
    return new Date(yearOrDate.getFullYear(), monthIndex + 1, 0).getDate();
  }

  return new Date(yearOrDate, monthIndex + 1, 0).getDate();
}

function resolveMonthYear(
  referenceDate: Date,
  monthIndex: number,
  day: number,
  explicitYear: number | null,
): number {
  if (explicitYear) {
    return explicitYear;
  }

  const candidate = new Date(referenceDate.getFullYear(), monthIndex, day);
  const referenceDay = new Date(referenceDate);
  referenceDay.setHours(0, 0, 0, 0);

  if (candidate < referenceDay) {
    return referenceDate.getFullYear() + 1;
  }

  return referenceDate.getFullYear();
}
