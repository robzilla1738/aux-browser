---
name: google-slides
siteSpecific: true
description: "Read Google Slides decks and edit selected slides, shapes and text with the editor."
icon: "/builtin-skills/v1/google-slides.svg"
autoInject:
  url:
    - docs.google.com/presentation/**
---

# Google Slides deck work

Check the Google account and deck title. Open `https://docs.google.com/presentation/u/<slot>/d/<deckId>/htmlpresent` for lightweight read-only viewing, or use `edit` in place of `htmlpresent` to make changes. Search with `/presentation/u/<slot>/?q=<encoded term>` and create under `/presentation/u/<slot>/create`. Some designs need screenshots to judge the actual slide layout. Scope a screenshot to the current slide, if the reading view exposes its bounds.

In the editor, use selectors and shortcuts before targeting pixels. `Cmd+M` adds a slide, `Cmd+D` duplicates it, `Cmd+Up/Down` moves it, `Cmd+Backspace` deletes it and `Cmd+Alt+1` opens grid view. `Cmd+K` adds a link and `Cmd+Option+Shift+X` inserts a text box. `Cmd+Option+I` followed by `I`, `T` or `S` opens image, table or shape insertion. `Cmd+Enter` starts presenting and `Shift+Cmd+Enter` starts from the current slide. After editing, check the resulting slide or thumbnail before moving on.
