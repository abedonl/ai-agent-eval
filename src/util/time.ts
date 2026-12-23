/**
 * Date helpers for the console. Everything on disk (run.json, flake reports) stores UTC ISO
 * timestamps, but every label a person reads is rendered in local time, so "today" and the
 * per-day trend buckets must be local too — otherwise a run at 07:30 shows as `12/04 07:30`
 * on the list yet counts as yesterday in the header.
 */

/** `YYYY-MM-DD` in the machine's timezone. Empty string for an unparsable input. */
export function dayKey(value: Date | string = new Date()): string {
  const date = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) return "";
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

/** `dayKey` shifted by N days, computed on the calendar so month ends and DST stay correct. */
export function shiftDayKey(days: number, from: Date = new Date()): string {
  return dayKey(new Date(from.getFullYear(), from.getMonth(), from.getDate() + days));
}
