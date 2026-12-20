/**
 * Completion streaks, stored locally per user.
 *
 * There is no `completed_at` column on the Supabase `tasks` table yet, so the
 * history of *which days* a task was completed lives in `localStorage` under
 * `nori-streak-log:<userId>`. The log keeps the unique completion dates (for
 * streak math) plus the task ids completed on each date, so "completed today"
 * can count tasks and re-toggling the same task done -> todo -> done on one
 * day cannot inflate the count. When a server-side `completed_at` lands, this
 * module is the single place that needs to change.
 */

export interface StreakLog {
  /** Unique local dates (YYYY-MM-DD) with at least one completion, sorted. */
  dates: string[];
  /** Task ids completed per date, used for the "completed today" count. */
  completions: Record<string, string[]>;
}

export interface StreakStats {
  /** Consecutive completion days ending today, or yesterday if today has none yet. */
  currentStreak: number;
  /** Longest run of consecutive completion days ever recorded. */
  longestStreak: number;
  /** Tasks completed on the local calendar day of `today`. */
  completedToday: number;
}

export const EMPTY_STREAK_LOG: StreakLog = { dates: [], completions: {} };

const DATE_STAMP_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Local calendar date as YYYY-MM-DD (not UTC, so evenings stay on the right day). */
export function localDateStamp(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function streakStorageKey(userId: string): string {
  return `nori-streak-log:${userId}`;
}

function isValidDateStamp(value: unknown): value is string {
  if (typeof value !== "string" || !DATE_STAMP_PATTERN.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

/** Shift a YYYY-MM-DD stamp by whole days. UTC math, so DST never skews the result. */
function shiftDateStamp(stamp: string, days: number): string {
  const [year, month, day] = stamp.split("-").map(Number);
  const shifted = new Date(Date.UTC(year, month - 1, day + days));
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function normalizeLog(raw: unknown): StreakLog {
  // Accept a bare array of dates as well as the current object shape.
  const record: Record<string, unknown> = Array.isArray(raw)
    ? { dates: raw, completions: {} }
    : raw && typeof raw === "object"
      ? (raw as Record<string, unknown>)
      : {};

  const completions: Record<string, string[]> = {};
  if (record.completions && typeof record.completions === "object" && !Array.isArray(record.completions)) {
    for (const [stamp, taskIds] of Object.entries(record.completions as Record<string, unknown>)) {
      if (!isValidDateStamp(stamp) || !Array.isArray(taskIds)) continue;
      const uniqueIds = [...new Set(taskIds.filter((id): id is string => typeof id === "string" && id !== ""))];
      if (uniqueIds.length > 0) completions[stamp] = uniqueIds;
    }
  }

  const rawDates = Array.isArray(record.dates) ? record.dates.filter(isValidDateStamp) : [];
  const dates = [...new Set([...rawDates, ...Object.keys(completions)])].sort();

  return { dates, completions };
}

export function readStreakLog(userId: string): StreakLog {
  try {
    const raw = window.localStorage.getItem(streakStorageKey(userId));
    if (!raw) return EMPTY_STREAK_LOG;
    return normalizeLog(JSON.parse(raw) as unknown);
  } catch {
    // Corrupt JSON or storage unavailable (private mode): start clean rather than crash.
    return EMPTY_STREAK_LOG;
  }
}

function writeStreakLog(userId: string, log: StreakLog): void {
  try {
    window.localStorage.setItem(streakStorageKey(userId), JSON.stringify(log));
  } catch {
    // Storage full/blocked: the in-memory state still updates for this session.
  }
}

/** Pure: return a new log with `taskId` recorded as completed on `stamp`. */
export function addCompletion(log: StreakLog, taskId: string, stamp: string): StreakLog {
  const normalized = normalizeLog(log);
  const existingIds = normalized.completions[stamp] ?? [];
  const completions = existingIds.includes(taskId)
    ? normalized.completions
    : { ...normalized.completions, [stamp]: [...existingIds, taskId] };
  const dates = normalized.dates.includes(stamp) ? normalized.dates : [...normalized.dates, stamp].sort();
  return { dates, completions };
}

/**
 * Record a task completion for today (local date) and persist it.
 * Returns the updated log so callers can refresh their state.
 */
export function recordTaskCompletion(userId: string, taskId: string, today: Date = new Date()): StreakLog {
  const next = addCompletion(readStreakLog(userId), taskId, localDateStamp(today));
  writeStreakLog(userId, next);
  return next;
}

export function computeStreakStats(log: StreakLog, today: Date = new Date()): StreakStats {
  const todayStamp = localDateStamp(today);
  // Ignore future stamps (clock skew / hand-edited storage) for stats as of today.
  const pastDates = normalizeLog(log).dates.filter((stamp) => stamp <= todayStamp);
  const dateSet = new Set(pastDates);

  let longestStreak = 0;
  let run = 0;
  let previous: string | null = null;
  for (const stamp of pastDates) {
    run = previous !== null && shiftDateStamp(previous, 1) === stamp ? run + 1 : 1;
    longestStreak = Math.max(longestStreak, run);
    previous = stamp;
  }

  // Grace rule: before today's first completion, yesterday's streak still counts.
  let cursor: string | null = dateSet.has(todayStamp)
    ? todayStamp
    : dateSet.has(shiftDateStamp(todayStamp, -1))
      ? shiftDateStamp(todayStamp, -1)
      : null;
  let currentStreak = 0;
  while (cursor !== null && dateSet.has(cursor)) {
    currentStreak += 1;
    cursor = shiftDateStamp(cursor, -1);
  }

  const recordedToday = new Set(normalizeLog(log).completions[todayStamp] ?? []).size;
  const completedToday = Math.max(recordedToday, dateSet.has(todayStamp) ? 1 : 0);

  return { currentStreak, longestStreak, completedToday };
}
