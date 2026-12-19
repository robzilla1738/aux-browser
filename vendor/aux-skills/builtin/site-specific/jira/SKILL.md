---
name: jira
siteSpecific: true
description: "Open Jira Cloud issues and edit fields through work views, board lists or JQL results."
icon: "/builtin-skills/v1/jira.svg"
autoInject:
  url:
    - "*.atlassian.net/jira/**"
    - "*.atlassian.net/browse/**"
    - "*.atlassian.net/issues/**"
---

# Jira Cloud work items

A known issue key goes to `https://<site>.atlassian.net/browse/<KEY>`. For a set of work items, go to `/issues/?jql=<encoded JQL>` and check filters and project context. `/jira/your-work` starts from personal work. Work in list view for triage or inspect the issue detail for a single change.

`C` creates a work item, `/` opens search, `?` shows shortcuts and `Cmd/Ctrl+K` opens the command palette where supported. In a list, `J` and `K` move, `O` opens, `A` changes assignee, `I` assigns to the current user and `M` starts a comment. Verify the issue key on every write as list selection can change.
