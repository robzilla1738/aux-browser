---
name: channel
description: "Use the bot connection for this Slack, Discord or Telegram task to read conversations or handle messages, reactions and subscriptions."
metadata:
  internal: true
---

# The current bot connection

Start with `channel.current()` to read `platform`, `channelId`, `threadId` and `messageId`. With IDs omitted, operations use the corresponding conversation or message currently in view. To change the scope, supply the full ID supplied by that connection.

| Need | Methods |
| --- | --- |
| Thread messages or participants | `fetchMessages({ threadId, limit, cursor, direction })`, `fetchThread({ threadId })`, `getThreadParticipants({ threadId })` |
| Channel history or information | `fetchChannelMessages({ channelId, limit, cursor, direction })`, `listThreads({ channelId, limit, cursor })`, `getChannelInfo({ channelId })` |
| Resolve a person | `getUser(userId)` |
| Reply or start a conversation | `postMessage({ threadId, message })`, `postChannelMessage({ channelId, message })`, `sendDirectMessage({ userId, message })` |
| Revise or remove a bot message | `editMessage({ threadId, messageId, message })` or `deleteMessage({ threadId, messageId })` |
| React or manage follow-up | `addReaction({ threadId, messageId, emoji })`, `removeReaction(...)`, `subscribeThread()`, `unsubscribeThread()`, `startTyping({ status })` |

A message accepts text, `{ markdown }` or `{ raw }`. Reactions take a Slack shortcode without colons or the Unicode emoji on Discord or Telegram. Use the current scope where possible and keep a follow-up in its original thread. Only perform visible actions the user has requested, and edit or delete only the bot's messages.
