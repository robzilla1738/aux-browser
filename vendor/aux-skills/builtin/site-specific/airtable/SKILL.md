---
name: airtable
siteSpecific: true
description: "Navigate Airtable workspaces, bases and views, or inspect and update a record."
icon: "/builtin-skills/v1/airtable.svg"
autoInject:
  url:
    - airtable.com
    - www.airtable.com
---

# Airtable records and views

Start with the workspace or base from the user's current session. Open a view, then a known record's detail pane. Refresh the snapshot after changes to filters, view or active record. Use the current URL for a durable link. Common Airtable IDs include `app` for a base, `tbl` for a table, `viw` for a view, `shr` for a share and `pag` for an interface page. A link that falls back to Home can mean it needs a different account or share URL.

Try `Cmd+/` for shortcuts. `Cmd+K`, `Cmd+J` and `Cmd+Shift+K` navigate bases, tables and views. In a grid, use `Space` to open the current record, `Shift+Space` to expand a cell, `Enter` to edit and `Escape` to back out. Forms may take `prefill_` and `hide_` query parameters. Check the displayed answers before any submission.
