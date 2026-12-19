---
name: confluence
siteSpecific: true
description: "Locate or edit a Confluence Cloud page, comment or structured block."
icon: "/builtin-skills/v1/confluence.svg"
autoInject:
  url:
    - "*.atlassian.net/wiki/**"
---

# Confluence Cloud pages

Open the result from workspace search or use its existing link. URLs in the form `/wiki/spaces/<space>/pages/<id>/<title>` resolve by ID, so a rename can change the last component. Open the page itself before editing and check its title and space before publishing changes.

`E` opens the editor on a page. `Cmd/Ctrl+K` inserts links and `Cmd/Ctrl+Shift+A` opens the macro picker. In the editor, `/` reveals block choices and `@` selects people. Typed `[]` or `<>` followed by Space creates an action item or decision if supported. The editor's heading commands are `Cmd/Ctrl+Option+1` through `6`.
