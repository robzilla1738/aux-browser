---
name: google-sheets
description: "Read, verify or edit a Google Sheets range, sheet, table, note or comment."
icon: "/builtin-skills/v1/google-sheets.jpg"
autoInject:
  keywords: ["google sheets", "spreadsheet"]
  url:
    - docs.google.com/spreadsheets/**
---

# Google Sheets

Choose the Google identity and confirm the tab name and `gid` before editing. Read the needed range and inspect a cell's formula in the formula bar when the distinction from its displayed value matters. Use the Name Box to jump to a range and paste tab-separated values from its top-left cell. Check destination endpoints, formulas, number formats and neighboring cells after a change. Use a full export or live sheet for decisions about missing rows.

If available, `googleSheets.getSpreadsheetInfo(url)` gives the title and the sheet names, `gid` values, grid IDs and observed sizes. `readSheet(url, gid)` and `readAllSheets(url)` use the HTTP preview, which can omit later data. Formatting, formulas, notes and other metadata in that preview can be partial. Verify anomalies in the editor or export.

For edit sessions that expose the Sheets adapter, call `connect(url)`, act, then `dispose()`. `writeMatrix(anchor, rows)`, `writeTsv(anchor, text)` and `writeHtml(anchor, html)` paste at the selected address. `navigateToCell(address)` and `switchSheet(gid)` navigate. `setNote(address, text)` changes the note, with an empty string clearing it. `addComment(address, text)` starts a thread. `readSelection()` copies the selected range, and `readSheetRich(gid)` reads cells from the open tab. A cell's identifier, A1 column, raw value, formula and note are distinct. Don't replace formulas with their current cached value in an existing sheet.

In an open spreadsheet, `Cmd+J` jumps to an address, `Cmd+Alt+M` comments and `Shift+F11` adds a sheet on macOS where those shortcuts are active.
