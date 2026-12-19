---
name: google-drive
siteSpecific: true
description: "Navigate Google Drive folders, run account-scoped searches and read or organize matching files."
icon: "/builtin-skills/v1/google-drive.svg"
autoInject:
  url:
    - drive.google.com
---

# Google Drive files

Choose the account first. Under `https://drive.google.com/drive/u/<slot>/`, use `my-drive`, `shared-with-me`, `recent`, `starred`, `trash`, `search?q=<encoded query>` or `folders/<id>`. An existing file preview can be opened from `https://drive.google.com/file/d/<id>/view?authuser=<slot>`.

A click commonly selects a result while a double-click opens it. Bind the action to the current result's accessible cell. When the preview opens in a dialog, scope reads to the dialog. Exit with `Escape`, then find the next result in a fresh snapshot. Use a screenshot when the preview has no readable text.

For a move or share, check the file's identity and current location before changing anything, then verify the destination or access list. Check whether a Google document opened a separate editor tab.
