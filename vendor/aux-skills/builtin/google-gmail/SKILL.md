---
name: google-gmail
description: "Find Gmail messages and attachments, read threads, or prepare a new draft or reply in the correct inbox."
icon: "/builtin-skills/v1/google-gmail.jpg"
autoInject:
  keywords: ["gmail", "email", "mail"]
---

# Gmail in Aux

Check the account switcher first. The numeric slot in `mail.google.com/mail/u/<slot>/` belongs to that browser profile. Use Gmail search operators such as `from:`, `subject:`, `after:`, `in:inbox` and `has:attachment`. Open matching threads for the exact text and consider only the scoped dates and participants. When using a browser, a thread landing in another account is a reason to re-check the slot and the visible identity.

## When the Gmail adapter is available

All calls take the account slot first. `getInbox(slot, offset)` lists inbox threads and `search(slot, query, {offset})` finds matches. Use `nextOffset` while `hasMore` is true. Search gives thread IDs, sender previews, subject and timestamp. `getThread(slot, threadId, {bodyFormat})` retrieves messages, with `markdown` as the default body format or `raw` for HTML. Markdown may put target URLs in a reference section. Thread IDs are account-specific.

`openThreadDetailsPage(slot, threadId)` opens the source. Use `downloadAttachment(slot, attachment.url, sessionRelativePath)` for authenticated attachments. `openComposer(slot, { to, cc, bcc, subject, bodyHtml })` opens a new draft. `openReplyComposer(slot, { threadId, mode, bodyHtml })` can prefill a `reply` or `replyAll`. Work in the returned page and close it only when the user's task allows it.

## Drafts and replies

Look for an existing matching conversation before starting a new one. Use relevant examples of the user's writing if tone matters. Verify the recipient list, subject, resulting body, attachments and reply mode in the composer. If there is no send instruction, stop at the draft or draft preview. Use the `gmail-draft` card or the action confirmation required by this session. A blank body is acceptable only when the person clearly asked for one.

Use the composer file input for attachments, with the session file selected through the page tool. Check Gmail's delivery state before saying a message was sent. An error or uncertain response needs inspection before a repeat.
