---
name: xlsx
description: "Read, analyze or edit Excel XLSX and XLSM workbooks with formulas, formats, tables, charts, links and macros preserved as needed."
icon: "/builtin-skills/v1/xlsx.svg"
---

# Excel workbook work

Use the bundled Python libraries from a session with a shell. `openpyxl` edits a workbook's existing structure. Use `pandas` where installed for analysis or plain data output, and avoid writing an existing formatted workbook back as a table. For a package-level feature `openpyxl` cannot preserve, inspect the parts with `zipfile` and XML before modifying them.

## Select the workbook mode

- For editing, load formulas with `data_only=False`. Read old computed values from a separate copy with `data_only=True`. Those values may be stale. Do not use the value-only copy for saving.
- When editing a macro-enabled file, use `keep_vba=True` and keep the XLSM extension. This preserves VBA parts without running the code. Keep `keep_links=True` when external workbook links matter.
- Use `read_only=True` for streaming large ranges and open normally if the task needs formatting or other workbook metadata. A styled empty area can make a sheet's reported dimensions larger than the actual data.

## Work within the existing structure

Inspect sheet order and visibility, named ranges, tables, formulas and references, data validation, merges, filter/sort state and relevant workbook properties. For IDs with leading zeros, choose the string type explicitly. Start on the intended sheet, then modify only cells and properties in scope. Keep existing widths, styles, data formats, hidden rows and other conventions. For new sheets, use consistent typography and number formats, clear units, a readable header and filters when they help users navigate.

Use sheet formulas for results expected to change with inputs. Put conventions, assumptions and sources beside the values or in cells referenced by period. Validate ranges and representative endpoints, and consider blanks, zero denominators and out-of-range inputs. Use a separate recalc in a spreadsheet application to verify results. `openpyxl` does not recalculate formulas, and a missing cached value is not confirmation of an error.

Save a new workbook unless an overwrite was requested. Reopen in formula mode, verify the changed cells and formulas, check the surrounding structures and compare relevant package entries. Report separately whether recalculation, rendering, external links and macros were exercised.
