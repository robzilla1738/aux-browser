---
name: google-calendar
siteSpecific: true
description: "Read Google Calendar agenda and search results, or prepare an event with time zone and guests."
icon: "/builtin-skills/v1/google-calendar.svg"
autoInject:
  keywords: ["Google Calendar", "Calendar"]
  url:
    - calendar.google.com
---

# Google Calendar events

Resolve the calendar account's numeric slot and use `https://calendar.google.com/calendar/u/<slot>/r/`. Add `agenda` for upcoming items, `day`, `week` or `month` for a schedule, or `search?q=<encoded query>`. Append `/YYYY/MM/DD` to a view to jump to a date.

Open `eventedit` under that base to prepare the form. Query parameters can prefill `text`, `details`, `location`, `add` (comma-separated guests), `ctz` (time zone), `vcon` (meeting link or `meet`) and `recur` (an RRULE). `dates` takes `start/end` using `YYYYMMDD` for whole days or `YYYYMMDDTHHmmSS` for timed events. Add `Z` for UTC. Check the form's final date, time zone, selected calendar and guests. Use the Calendar draft format for a preview, and verify the visible event and invitation state after an authorized save.

`T` jumps to today, `J` and `K` change periods, `C` opens a new event and `E` edits the selected one. Refresh the snapshot when a dialog or side pane opens.
