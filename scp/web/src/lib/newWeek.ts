/** When the plan's week is over, and a reminder for the planner's own calendar: the app sends no e-mail. */
const DAY = 86_400_000;
const at = (iso: string) => Date.parse(`${iso}T00:00:00Z`);

/** Days since the plan's first day, once a whole week has passed; null before that. */
export function daysOld(start: string, today: string): number | null {
  const days = Math.round((at(today) - at(start)) / DAY);
  return days >= 7 ? days : null;
}

/** The first day of the week under way, counted from the plan's own first day: where the next plan should start. */
export function weekUnderWay(start: string, today: string): string {
  const weeks = Math.max(1, Math.floor((at(today) - at(start)) / DAY / 7));
  return new Date(at(start) + weeks * 7 * DAY).toISOString().slice(0, 10);
}

/** A calendar file (RFC 5545) that repeats every week on the weekday the plan's weeks start, at 9:00 wherever the planner is. */
export function weeklyReminder(company: string, start: string, today: string, link: string): string {
  const stamp = (iso: string) => iso.replace(/-/g, "");
  const words = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
  let first = weekUnderWay(start, today);
  if (first <= today) first = new Date(at(first) + 7 * DAY).toISOString().slice(0, 10);
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//SAPINAXIS 67//Weekly plan//EN", "BEGIN:VEVENT", `UID:new-week-${stamp(start)}-${encodeURIComponent(company).slice(0, 60)}`,
    `DTSTAMP:${stamp(today)}T000000Z`, `DTSTART:${stamp(first)}T090000`, "DURATION:PT30M", "RRULE:FREQ=WEEKLY",
    `SUMMARY:${words(`Start a new planning week: ${company}`)}`, `DESCRIPTION:${words(`Bring in stock, sales and open orders, then start the new week.\n${link}`)}`, `URL:${link}`,
    "BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:Start a new planning week", "TRIGGER:PT0M", "END:VALARM", "END:VEVENT", "END:VCALENDAR"];
  return lines.map(fold).join("\r\n") + "\r\n";
}
/** No line longer than 75 bytes: a longer one goes on after a line break and a space. */
function fold(line: string): string {
  const size = (s: string) => new TextEncoder().encode(s).length;
  let out = "", row = "";
  for (const c of line) {
    if (size(row + c) > 75) { out += `${row}\r\n`; row = " "; }
    row += c;
  }
  return out + row;
}
