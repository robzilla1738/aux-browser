---
name: linkedin
description: "Find LinkedIn people, companies, jobs, posts and messages, or prepare an authorized reply or connection request."
icon: "/builtin-skills/v1/linkedin.svg"
autoInject:
  keywords: ["linkedin"]
---

# LinkedIn

Work in the person's existing session and verify the account. Start at the relevant destination under `https://www.linkedin.com/`: `messaging/` for DMs, `search/results/people/?keywords=<encoded query>` for people, `mynetwork/invitation-manager/` for requests, or `notifications/`. Other search result types include all, posts, companies, products and schools. Sales Navigator has its own `sales/home`, `sales/accounts/dashboard`, `sales/lists/people` and `sales/inbox/`. When the application swaps panes, use a fresh snapshot.

## Structured access where this session provides it

- `linkedin.getMe()` identifies the current viewer; look for the MiniProfile entry in `included`. `getProfile(identifier)` accepts a public identifier or URL. Relevant returned fields include `fullName`, `headline`, `publicIdentifier`, experience and education.
- `searchPeople(query, { offset, limit })` and `searchCompanies(query, { offset, limit })` give a `paging` object and results with titles, profile or company URLs, URNs and other fields. `getCompany(slug)` and `getJob(id)` inspect one record. `getUserPosts(identifier, { start, count })` lists visible posts.
- `getInbox({ createdBefore })` gives conversation previews. `getConversation(threadIdOrUrn, { createdBefore })` gives messages newest first. Both use the last response's `nextCreatedBefore` for the next page. Use the inbox's `threadId`, participants and `canReply` to identify the correct thread. Messages carry sender, text, `sentAt`, links and attachments. Use `subscribeMessages(callback, options)` for an explicitly requested ongoing watch if the session offers it, with the normal polling interval.
- `sendMessage({ threadId, text })` replies in an existing thread. Use `{ recipients, text }` for a new one, with public identifiers or profile URNs. Preview any draft with the correct recipient and earlier context using `linkedin-draft`. `linkedin-post` and `linkedin-post-draft` are used for posts.
- `getReceivedInvitations({ start, count })` lists incoming invitations. Pass the selected invitation object to `acceptInvitation` or `ignoreInvitation` so the required secret stays in the runtime. `sendInvitation({ identifier, customMessage })` creates a new request. The note may be dropped when the account lacks that feature. `withdrawInvitation(idOrUrn)` takes a sent invitation identifier. For sent requests use `/mynetwork/invitation-manager/sent/`. `invalidateCache()` discards the cached session if the account changes.

Honor service limits and the user's requested scope. Stop on a restriction, repeated throttle or checkpoint. Check sign-in state after authentication errors before retrying. Do not automate bulk outreach or repeatedly submit failed writes. Read the resulting thread or invitation state before reporting success.
