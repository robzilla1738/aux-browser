---
name: clickup
siteSpecific: true
description: "Find ClickUp items with its command bar and update tasks, views or Inbox notifications."
icon: "/builtin-skills/v1/clickup.svg"
autoInject:
  url:
    - app.clickup.com
---

# ClickUp tasks and Inbox

Search from the command bar (`Cmd/Ctrl+K`) and use the actual task URL once it opens. Keep the task in the signed-in browser workspace. If ClickUp offers a desktop handoff, use the web option or adjust Detect Desktop App when the user wants the browser to stay in control.

`T` starts a task and `Escape` returns to the list. For an open task, `Shift+S`, `Shift+D`, `Shift+A`, `Shift+M` and `Shift+P` select status, due date, assignee, comment and priority respectively. `Shift+T` starts a subtask and `Shift+.` controls the timer. `L`/`B`/`C` switch list, board and calendar where shown.

In Inbox, `O` or `Enter` opens the selected row. Use `J`/`K` to move, `E` to clear, `Z` to snooze and `U` to toggle unread. Read the resulting state after an action because the list can reflow.
