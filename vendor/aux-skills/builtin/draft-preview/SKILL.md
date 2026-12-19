---
name: "draft-preview"
description: "Render a preview card for requested email, chat, social and calendar drafts before any external action."
icon: "/builtin-skills/v1/draft-preview.jpg"
---

# Draft previews

Choose the card for the destination and write a fenced block whose language is exactly the card's fence name below, holding one JSON object and nothing else (line breaks inside strings as `\n`). Aux draws the card in place of the block, with the author, the words as they will read, the length against the destination's limit and a Copy button, so do not repeat the draft's words outside the block. Draft-only requests end with the preview. For a requested external action, use the session's action confirmation when required, then act only on the intended payload. Include relevant thread context when it exists, and leave optional metadata out when you cannot verify it.

| Fence | Fields |
| --- | --- |
| `gmail-draft` | `to` address array, optional `cc` and `bcc` arrays, `subject` and `body` |
| `imessage-draft` | `to`, `draft`, `messages` with `sender` (me or them) and `message`, optional `attachments` of session-relative paths |
| `linkedin-draft` | `to`, `draft`, `messages` with `name`, `timestamp` and `message`, plus `profiles` with `name` and optional `avatarUrl` |
| `slack-draft` | `workspace`, `channel` without the hash, `draft`, and the same message/profile fields as LinkedIn |
| `calendar-event-draft` | `title`, readable `time`, `calendarName`, `location`, `attendees` with `name` and `email` (organizer first), `description`, `draft`, optional `reminder`, `source`, `availability`, `visibility` or `color` |
| `tweet` | `authorName`, `handle`, `avatarUrl`, `timestamp`, `body`, optional `stats` with replies, reposts, likes and views |
| `x-tweet-draft` | `profile` with `authorName`, `handle` and optionally `avatarUrl`, plus `body` |
| `linkedin-post` | `authorName`, `headline`, `avatarUrl`, `timestamp`, `body`, optional `stats` with reactions and comments |
| `linkedin-post-draft` | `profile` with `authorName`, `headline` and optionally `avatarUrl`, plus `body` |

Message templates accept `body` as a draft alias. The iMessage card also accepts a single `attachment` or `attachmentPath`, or plural `attachmentPaths`. LinkedIn and Slack timestamps should parse as dates. Provide the per-name avatar when it is available so the card can associate it with the right message. A Calendar attendee may also carry `avatarUrl`.

```gmail-draft
{"to":["casey@example.com"],"subject":"Thursday review","body":"Could we move the review to 2 p.m. Thursday?"}
```

```slack-draft
{"workspace":"North Team","channel":"design","messages":[{"name":"Jay","timestamp":"2026-01-20T16:00:00Z","message":"Do we have the new mockups?"}],"draft":"The new mockups are in the project folder."}
```

```x-tweet-draft
{"profile":{"authorName":"Casey Lee","handle":"caseylee"},"body":"Shipped the new launcher today.\n\nType a few letters, get the tab you meant."}
```
