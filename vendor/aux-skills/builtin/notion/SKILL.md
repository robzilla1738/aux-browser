---
name: notion
description: "Read or edit Notion pages, block trees and database rows in the intended account and workspace."
icon: "/builtin-skills/v1/notion.jpg"
autoInject:
  keywords: ["notion"]
  url:
    - "*.notion.com/**"
    - "*.notion.so/**"
    - "*.notion.site/**"
---

# Notion pages and databases

Open the correct workspace, then go to the page or database by its current link or use workspace search. Check the selected view before acting on filtered data. Use a save or read-back check before reporting a change. In the browser, use the slash menu for a new block, native database controls for row properties, and existing templates for repeatable page layouts.

## Structured access when provided

Use `notion.listAccounts()` if the identity is ambiguous. Create one `notion.getClient({ email, workspaceName })` and reuse it in the session. Without those parameters the first available account and workspace can be selected. The current user and space can be checked through `client.currentUser` and `client.currentSpace`. On expired or changed sign-in, `notion.invalidateCache()` followed by one new client avoids using stale account context.

- `client.search({ query, limit, isNavigableOnly, excludeTemplates, sort })` returns blocks. Supported sort fields include `relevance`, `lastEdited` and `created`. `searchPagesWithParent(parentId, query)` narrows to one parent.
- `client.getBlock(pageIdOrUrl)` returns one block. Read its `id`, `title` and `get('type')` or iterate `children`. `blockToMarkdown(block)` can summarize the fetched tree without another request.
- `block.children.addFromMarkdown(markdown)` appends body blocks. `addNew('page', { title })` creates a subpage, and `addNew(type, { title, checked })` works for suitable block types. `block.set('properties.title', [[title]])` changes the title separately. Use `client.runInTransaction(async () => { /* awaited writes */ })` where several linked changes should apply together.
- `client.getCollectionView(url)` gets one database view. `view.collection.getRows()` returns rows that support `getProp(name)`. `collection.addRow(properties)` adds a row. `view.buildQuery({ filter, sort }).execute()` lets you select and order results before reading.
- `block.moveTo(target, position)` supports before, after, first-child and last-child. `block.remove()` moves a block to Trash. A permanent removal needs a clear instruction. `block.set('format.block_locked', boolean)` sets editability.

Verify workspace limits before creating many blocks. Keep signed upload URLs and similar credentials out of outputs. For workspace UI details see the browser's Notion site skill.
