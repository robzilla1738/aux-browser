---
name: pdf
description: "Read and render PDF pages, join, split or rotate files, or inspect and fill PDF forms."
icon: "/builtin-skills/v1/pdf.jpg"
---

# PDF files in Aux

When `aux.pdf` is offered in the REPL, await each operation. Page lists contain one-based page numbers. Omitting the list selects every page. Prefer a separate output path and open the result to verify the changed pages.

| Operation | Arguments and result |
| --- | --- |
| `extractText` | `{ filePath, pages }` returns embedded text per page. Image-only documents require OCR separately. |
| `renderPages` | `{ filePath, outputDir, pages, maxDimension }` writes numbered PNG files by page and returns their paths and sizes. The optional maximum dimension defaults to 1600 and ranges from 256 to 4096 px. |
| `merge` | `{ files, outputPath }` takes ordered file objects with `filePath` and optional `pages`. |
| `split` | `{ filePath, outputDir, pages }` writes individual PDF files for the requested pages. |
| `rotate` | `{ filePath, outputPath, pages, degrees }` rotates relative to the current orientation. Use a signed quarter-turn, half-turn or three-quarter turn. |
| `getFormFields` | `{ filePath }` gives field IDs, types, available choices and export values. |
| `fillFormFields` | `{ filePath, outputPath, fields }` uses `{ field_id, value }` records. Pass a listed choice, a checkbox boolean or the export value for a radio button as appropriate. XFA forms are outside this API. |

If you have a shell but no PDF global, bundled `pdfinfo` inspects metadata, `pdftotext` extracts text and `pdftoppm -png` renders pages. For operations that change PDF structure or form data, use the available PDF editor or show the specific limitation. Confirm the final form values and rendering before delivering a filled document.
