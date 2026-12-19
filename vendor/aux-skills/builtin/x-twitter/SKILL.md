---
name: x-twitter
description: "Read X profiles, posts, threads and timelines, or prepare a post, reply or direct message."
icon: "/builtin-skills/v1/x-twitter.svg"
autoInject:
  keywords: ["twitter", "tweet", "x.com"]
  url: ["x.com", "twitter.com"]
---

# X (Twitter)

Use the existing signed-in session. In a browser, open the selected user's profile or a known `/status/<id>` link, or search with operators such as `from:`, `to:` and `since:`. Check the author handle and thread context. Distinguish the conversation from quoted posts. Prepare a draft before an external write when the user requested drafting or the session requires approval.

## Structured adapter where offered

- Identity: `twitter.getMe()` and `getUser(handleWithoutAt)`. Use the returned ID for user actions.
- Content: `getTweet(postId)` reads one post, `getTweetThread(postId)` includes visible same-author replies, `getUserTweets(handle, options)` lists a profile's posts, and `getTimeline(options)` is the Following timeline. `search(query, { count, product, cursor })` supports Latest, Top, People, Photos and Videos. `getBookmarks(options)` and `getNotifications(options)` read the signed-in user's data. Use `nextCursor` for more and distinguish it from an ID.
- Messages: `getDmInbox()` lists conversations, and `getDmConversation(conversationId, { maxId })` retrieves an older page using its `nextCursor`. A conversation ID may join numeric user IDs with a dash. `sendDm(userId, text, { mediaId, replyToId })` uses a user ID.
- Writes: `tweet(text, { mediaIds })` and `reply(postId, text, { mediaIds })` publish. `deleteTweet`, `like` / `unlike`, `retweet` / `unretweet` and `bookmark` / `unbookmark` take a post ID. `follow` / `unfollow`, `block` / `unblock` and `mute` / `unmute` take a user ID.

A post exposes `id`, `text`, `author`, `createdAt`, media, engagement counts and possible reply or quote links. Use the Aux `tweet` and `x-tweet-draft` cards for previews. Verify the resulting post, reply, reaction or recipient after an authorized action.
