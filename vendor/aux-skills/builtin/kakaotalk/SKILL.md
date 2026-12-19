---
name: KakaoTalk
description: "Inspect recent KakaoTalk chats or search their messages on macOS."
icon: "/builtin-skills/v1/kakaotalk.svg"
platform: ["mac"]
settingsGate: experimental.kakaotalk
---

# Reading KakaoTalk

Use the Mac's selected KakaoTalk session and the user's existing access. This integration is for reading. If the session offers `kakaotalk`, call `listChats({ limit })` to find the chat. `getHistory(chatId, { limit, beforeLogId })` reads older messages, using the oldest observed log ID as a cursor. `search({ text, chatId, since, until, limit })` narrows the search. Keep `chatId`, `logId` and `authorId` as strings throughout. Message type `1` is plain text. Other types may carry media or an event instead.

Search is over a recent window and can be truncated. Narrow the dates or use the thread's history when that matters. Share the requested facts or excerpts, keeping unrelated conversation private.

If Aux Computer Use lacks the macOS permission, explain why it's needed and show the empty `imessage-permission` fence if supported. Wait for the person to grant it before trying again. KakaoTalk reading is unavailable in a private session.
