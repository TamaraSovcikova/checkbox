import { addDaysIso } from "./tz";

// A parked task leaves every list, so it carries a day to look at it again.
// Without one, parking was deletion with extra admin.
export const PARK_REVIEW_DAYS = 30;

const CLEARING = new Set(["", "null", "none", "undefined"]);

// Parking without naming a day gets the default; un-parking clears the day.
// Every task writer runs this, so the two fields cannot disagree.
export function applyParkRule(
  body: Record<string, unknown>,
  today: string
): Record<string, unknown> {
  if (!("parked_at" in body)) return body;
  const v = body.parked_at;
  const off = v == null || v === false || (typeof v === "string" && CLEARING.has(v.trim().toLowerCase()));
  if (off) return { ...body, parked_at: null, park_review_on: null };
  if (body.park_review_on) return body;
  return { ...body, park_review_on: addDaysIso(today, PARK_REVIEW_DAYS) };
}

// The day a parked task is due another look. Rows parked before the column
// existed have no day of their own, so they count from the day they were parked.
export function parkReviewDay(t: {
  parked_at: string | null;
  park_review_on?: string | null;
}): string | null {
  if (!t.parked_at) return null;
  return t.park_review_on ?? addDaysIso(t.parked_at.slice(0, 10), PARK_REVIEW_DAYS);
}

// The same rule in SQL: open parked tasks whose day has come.
// Binds: user id, today.
export const PARKED_DUE_SQL = `SELECT id, seq, title, parked_at, park_reason,
       COALESCE(park_review_on, date(substr(parked_at, 1, 10), '+${PARK_REVIEW_DAYS} days')) AS review_on
  FROM tasks
 WHERE user_id = ? AND status != 'done' AND parked_at IS NOT NULL
   AND COALESCE(park_review_on, date(substr(parked_at, 1, 10), '+${PARK_REVIEW_DAYS} days')) <= ?
 ORDER BY review_on, parked_at`;
