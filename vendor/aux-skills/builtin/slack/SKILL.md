---
name: slack
description: "Read Slack workspace conversations and files or prepare an exact draft for the appropriate channel, DM or thread."
icon: "/builtin-skills/v1/slack.jpg"
autoInject:
  keywords: ["slack"]
---

# Slack workspaces and conversations

Pick the workspace first. In the browser, verify its URL and name and open the intended channel or DM before assuming the search results come from the right team. Use channel, person and date search filters and read enough of the thread to establish the answer. For a draft in the user's voice, use a few relevant messages they wrote there. Distinguish a channel post from a threaded reply.

When `slack` is available, `listWorkspaces()` lists workspace names, team IDs, member counts, URLs, current user IDs and status. `joined` means ready, `pending-invite` is not yet joined and `needs-login` requires the user's browser sign-in. Get `slack.getClient(teamId)` for a particular workspace. Omitting the team can use the last active one. Keep the returned WebClient for later calls. Never expose its credentials.

Use `client.search.messages({ query })` for search, `conversations.list({ types, limit, cursor })` to locate channels, `conversations.history({ channel, limit, cursor })` for messages and `conversations.replies({ channel, ts })` for the thread. IDs in the current workspace are safer than channel names. Use `chat.postMessage({ channel, text, thread_ts })` only for an intended send. `filesUploadV2` takes `channel_id`, `thread_ts` for replies, `initial_comment` and either one `file` or `content` or several `file_uploads`. Attachments can have filename, title, file type and alt text as needed.

For drafts, output the `slack-draft` preview and retain the original thread unless the requester wants a new one. After an authorized post, confirm the returned message or visible thread state.
