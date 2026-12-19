---
name: trello
siteSpecific: true
description: "Organize Trello Inbox, board and card work and find assignments by member or due date."
icon: "/builtin-skills/v1/trello.svg"
autoInject:
  url:
    - trello.com
    - www.trello.com
---

# Trello board work

Start at the Inbox for new work, `https://trello.com/u/my/cards` for personal assignments or a saved board link for board context. Use the visible card permalink when handing a result back to the user. Search can combine filters such as `board:`, `@me`, `due:`, `is:open` or `has:attachments`.

Sequences `G,I`, `G,P` and `G,B` navigate Inbox, Planner and Board. `B` opens the board switcher. `F` filters the board and `X` clears filters. On a card, `T` edits the title, `N` adds a card underneath and `C` archives it. Use `Shift+?` for the active shortcut list. Verify the board and list before moving or archiving a card.
