import assert from "node:assert/strict";
import test from "node:test";
import { daysOld, weeklyReminder, weekUnderWay } from "../scp/web/src/lib/newWeek.ts";

test("a new week is due once seven days have passed, and starts with the week under way", () => {
  assert.equal(daysOld("2027-01-04", "2027-01-10"), null);
  assert.equal(daysOld("2027-01-04", "2027-01-11"), 7);
  assert.equal(weekUnderWay("2027-01-04", "2027-01-05"), "2027-01-11");
  assert.equal(weekUnderWay("2027-01-04", "2027-01-11"), "2027-01-11");
  assert.equal(weekUnderWay("2027-01-04", "2027-01-28"), "2027-01-25");   // Thursday of the fourth week
});

test("the calendar reminder comes every week on the plan's weekday, and says which company", () => {
  const file = weeklyReminder("Kaveri Pumps, Coimbatore; and a name that goes on for much longer than one line — ok", "2027-01-04", "2027-01-28", "https://example.com/#/execution/roll");
  for (const line of file.split("\r\n")) assert.ok(new TextEncoder().encode(line).length <= 75, line);
  const whole = file.replace(/\r\n /g, "");
  assert.match(whole, /DTSTART:20270201T090000\r\n/);   // Monday 1 February
  assert.match(whole, /RRULE:FREQ=WEEKLY\r\n/);
  assert.match(whole, /SUMMARY:Start a new planning week: Kaveri Pumps\\, Coimbatore\\; and/);
  assert.match(whole, /URL:https:\/\/example.com\/#\/execution\/roll\r\n/);
  assert.ok(whole.startsWith("BEGIN:VCALENDAR\r\n") && whole.endsWith("END:VCALENDAR\r\n"));
});
