---
name: google-docs
description: "Work in the correct Google Docs account to read a document, apply precise edits or leave suggestions."
icon: "/builtin-skills/v1/google-docs.jpg"
autoInject:
  keywords: ["google docs", "document"]
  url:
    - docs.google.com/document/**
---

# Google Docs

Resolve the account before building a `/document/u/<slot>/d/<id>/edit` URL. For a read, use the tab's readable view or obtain a document export where offered. Canvas-rendered text sometimes needs the editor's text or accessibility controls. Use visible editor state for selection and verification. For a small change, find the exact phrase and inspect its context before replacing it. For suggestions, check the editor's mode and restore it after the edits. Attach a comment to the intended selection.

If this session exposes `googleDocs`, `parseUrl(url)` returns `docId` and `uid`. `getDocumentText(target)` or `getDocumentHTML(target)` can read without opening a tab. Pass the full URL or `{ docId, uid }`. For edits call `connect(url)`, then use the live editor methods, then `dispose()` in a `finally` block. Read `getLiveText()` immediately before computing indices. `applyDiffs(edits)` takes replace, insert and delete operations with `startIndex`, `endIndex` for a range and `text` for inserted content. `applyDiffsAsSuggestions(edits, explanation)` uses suggesting mode. Re-read after edits to confirm the resulting passage.

`getTitle()` and `getSelectedContent()` inspect the open editor. Use `selectTextRange(start, end)` with `insertText`, `insertHtmlContent`, `pasteFromMarkdown`, `deleteSelection` or `addComment` for a targeted change. `selectAll()` selects the full document. HTML paste uses the editor's supported formatting and Markdown paste depends on the menu command. Check the result when pasting rich content.

Common Mac keys are `Cmd+F` for Find, `Cmd+Shift+H` for Find and replace, `Cmd+Alt+M` for a comment and `Cmd+Alt+1` through `6` for headings.
