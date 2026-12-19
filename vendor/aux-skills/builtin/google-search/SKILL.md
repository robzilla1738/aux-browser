---
name: google-search
description: "Search Google when the normal web search results are insufficient or when the user asks for Google's results."
icon: "/builtin-skills/v1/google-search.jpg"
---

# Google result pages

Start with the web search tool for broad research. If you need a Google-specific result, open `https://www.google.com/search?q=<encoded query>` in a task tab. Read result titles and outbound links from the current results, then visit the source for facts the snippet cannot establish. Get the next page with the result controls or the `start` offset. If you encounter consent or a security check, pause and follow the browser handoff guidance.

If the runtime offers `googleSearch.search(query, options)`, it returns result objects with `title`, `url`, optional `sourceName`, `publishedAtText`, `snippet` and `sitelinks`. Options include `limit`, `start`, `safeSearch`, `language`, `country` and `time` (day, week, month or year). Run one search at a time and refine from the results. The default next-page offsets are 10, 20 and so on. If parsing fails, verify with the visible results page.
