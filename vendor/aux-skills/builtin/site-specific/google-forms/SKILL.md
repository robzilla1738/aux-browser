---
name: google-forms
siteSpecific: true
description: "Create or edit a Google Form and inspect its questions, responses and settings."
icon: "/builtin-skills/v1/google-forms.svg"
autoInject:
  url:
    - docs.google.com/forms/**
---

# Google Forms editor

Choose the correct account, then open `https://docs.google.com/forms/u/<slot>/d/<formId>/edit` for an existing form. The same account base (ending `/u/<slot>/`) offers `create` and `?q=<encoded search>`. The editor has Questions, Responses and Settings. Read each new snapshot after switching tabs or adding items because focus can move.

On macOS, keep Command held and press `I` followed by `I`, `H`, `P`, `V` or `B` to add a question, heading, image, video or section. `Cmd+Shift+D` duplicates the item and `Cmd+Shift+K/J` moves it. `Option+Shift+D` removes the item. When the keyboard route fails, use the labeled editor toolbar so you know which item got the change.
