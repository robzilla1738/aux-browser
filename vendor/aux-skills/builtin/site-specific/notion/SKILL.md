---
name: notion
siteSpecific: true
description: "Use the Notion website to navigate workspaces and edit pages, database views and blocks."
icon: "/builtin-skills/v1/notion.svg"
autoInject:
  url:
    - notion.so
    - www.notion.so
    - "*.notion.site"
---

# Notion in a tab

Use a copied page or database URL within the selected workspace. Public pages may be on `notion.site`. In the workspace use Search for an object, Inbox for assignments and mentions, and Library for the broader page tree.

`Cmd/Ctrl+P` or `Cmd/Ctrl+K` opens the jump UI, `Cmd/Ctrl+L` copies a page link, `Cmd/Ctrl+N` creates a page and `Cmd/Ctrl+Shift+M` starts a comment. Use `/` for block type commands, `Cmd/Ctrl+/` for the current block menu, `Cmd/Ctrl+D` to duplicate a selection and `Tab`/`Shift+Tab` to change indentation. Optional Markdown shortcuts include `[]` for a checklist item, `#` to `###` for headings and `>` for a toggle followed by Space. Check the resulting block when entering a sequence.
