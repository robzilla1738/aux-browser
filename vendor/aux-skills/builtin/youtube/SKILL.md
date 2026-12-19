---
name: youtube
description: "Find YouTube videos, caption tracks and transcripts, metadata or comments."
icon: "/builtin-skills/v1/youtube.jpg"
autoInject:
  keywords: ["youtube", "video transcript", "youtube comments", "youtube search"]
---

# YouTube

Work from a watch URL or video ID. Check that the title and channel match before reading captions. Depending on the video's options, the visible transcript is available below the player or through the description menu. Capture time references where they matter. Use the actual comment sort mode and pagination, and distinguish comment text from the video owner's statements.

When the session offers the `youtube` helper, `search(query, { limit, lang, region })` gives video IDs, URLs, titles, channel names and thumbnails. It accepts a video ID or a watch, Shorts, live, embed or `youtu.be` link in later calls. `getMetadata(input)` brings back the title, description, duration, channel, public statistics and live status where available. `listTranscriptLanguages(input)` lists caption tracks. Use `getTranscript(input, { lang, includeTimestamp: true })` for timestamped citations, or omit the options for default plain captions.

`getComments(input, { limit, continuation, lang, region })` returns top-level comments, their authors and any links or count labels YouTube includes. Follow the returned `continuation` when `hasMore` is set. Never infer that a video has no spoken content just because it has no available caption track.
