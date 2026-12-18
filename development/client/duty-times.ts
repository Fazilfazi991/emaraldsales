import { businessDay } from "../src/shared.js";

const clock = new Intl.DateTimeFormat("en-AE", {
  timeZone: "Asia/Dubai", hour: "numeric", minute: "2-digit", hour12: true,
});
const date = new Intl.DateTimeFormat("en-AE", {
  timeZone: "Asia/Dubai", day: "numeric", month: "short", year: "numeric",
});

// Keep the real punch times, including dates for overnight shifts and multi-day filters.
export function dutyTimes(row: Record<string, unknown>, from: string, to = from) {
  function stamp(value: unknown) {
    const instant = new Date(String(value));
    const time = clock.format(instant);
    return from === to && businessDay(instant) === from ? time : `${date.format(instant)} · ${time}`;
  }
  return {
    start: row.first_start ? stamp(row.first_start) : "—",
    end: row.last_end ? stamp(row.last_end) : row.first_start ? "Ongoing" : "—",
  };
}
