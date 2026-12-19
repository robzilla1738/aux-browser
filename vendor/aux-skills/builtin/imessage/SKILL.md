---
name: Messages
description: "Read or draft Apple Messages conversations on macOS, including SMS verification steps when the session allows it."
icon: "/builtin-skills/v1/imessage.svg"
platform: ["mac"]
---

# Apple Messages on Mac

Use Messages with the user's approval and current macOS access. If the session offers `imessage`, use `listChats({ limit })` to get chat GUIDs, recipients and unread counts. `getHistory(guid, { limit, sinceRowid })` reads a conversation in chronological order. `search({ text, sender, since, limit })` searches recent messages, and `contacts(name)` resolves contact handles. Summarize only what the user asked for. Use a previously seen row ID to avoid re-reading old entries.

`waitForCode()` is intended for a code just requested by the current sign-in. It may return a recent `received` result or `timeout` with `sinceRowid`. Continue later from that cursor if delivery is delayed. Avoid reading unrelated messages and don't echo the code in chat unless the user requested it.

Confirm the recipient and exact text against the thread. Show the `imessage-draft` preview with a small amount of prior context and the paths of any attachments. When available, submit `{ type: 'imessage-draft', data: { to, draft, messages, attachments } }` through `request_action_confirmation` and follow the approved payload. When the user requests only a draft, return the card and wait.

A confirmed send uses one `imessage.send` call with `{ chatGuid, text, attachmentPaths }` for an existing thread or `{ to, text, attachmentPaths }` for a new one-to-one conversation. Use a GUID for a group. Resolve an ambiguous handle before sending. Check the returned delivery state. An `unconfirmed` result does not establish delivery and a thrown error requires checking before retry.

If a permission request is blocked, explain what access Messages needs and stop until it is granted. The empty `imessage-permission` fence renders the access affordance where supported. A first-send automation grant is under System Settings → Privacy & Security → Automation for Aux Computer Use and Messages. Private sessions cannot use the Messages integration.
