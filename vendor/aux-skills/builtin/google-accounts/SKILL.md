---
name: google-accounts
description: "Resolve the signed-in Google identity before opening or changing Gmail, Docs, Drive, Calendar, Sheets or Slides."
icon: "/builtin-skills/v1/google-accounts.jpg"
autoInject:
  keywords: ["google", "구글", "グーグル", "谷歌"]
---

# Selecting a Google account

Google links can carry a session slot such as `/u/1/`. Work out the account from its email address or visible account switcher before constructing that URL. A slot number can change between browser profiles and must not be carried across Spaces. When provided, `googleAccounts.print()` shows the current accounts, and `googleAccounts.list()` returns their `accountId`, `name`, `email` and `profileImageUrl`.

Use the selected account consistently for the whole task. If an expected item is absent, verify both the account and the destination before trying another identity. Ask when the task leaves two plausible accounts.
