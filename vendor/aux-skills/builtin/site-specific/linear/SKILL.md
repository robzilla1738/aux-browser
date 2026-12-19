---
name: linear
siteSpecific: true
description: "Find or update Linear issues, projects and Inbox items using direct links and command search."
icon: "/builtin-skills/v1/linear.svg"
autoInject:
  url:
    - linear.app
    - linear.new
---

# Linear issue work

Use the current workspace's search or paste an existing issue link. `https://linear.new` starts a new issue; `/team/<teamId>/new` under `linear.app` starts it in a known team. Confirm the team before saving. Open a specific issue or project before editing it.

`/` is global search, `Cmd/Ctrl+F` searches the current view and `Cmd/Ctrl+K` opens commands. Sequences include `O,I` for issue search, `G,I` for the Inbox and `O,D` for project documents. There may be more than one composer (`C` or `V`). In Inbox, `H` snoozes a selected item and `Shift+S` unsubscribes from its issue.
