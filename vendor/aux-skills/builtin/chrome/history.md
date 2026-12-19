# Visited pages

Pass millisecond timestamps to `chrome.history.search({ text, startTime, endTime, maxResults })`. `getVisits({ url })` gives visits for a specific page. History is the active profile's record.

When directly requested, record a URL through `addUrl({ url })`, remove one through `deleteUrl({ url })`, or clear a confirmed time range using `deleteRange({ startTime, endTime })`.
