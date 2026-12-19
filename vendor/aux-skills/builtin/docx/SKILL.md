---
name: docx
description: "Inspect, author or edit Word DOCX files, including comments, images, tables, sections and tracked changes."
icon: "/builtin-skills/v1/docx.jpg"
---

# Word files

Use the session's shell with the bundled `python-docx` package. A DOCX is an OOXML ZIP. Open the original with `docx.Document` for targeted edits, and save a separate output unless the user wants a replacement. Use `zipfile` and an XML parser for items the object model does not expose. If the shell or a rendering application is unavailable, state the specific verification limit.

## Inspect and edit

Check the document's sections, styles and relevant ZIP parts before choosing an approach. Inspect headers, footers, tables, inline shapes, comments, notes and revision markup when they are in scope. The paragraph list covers only part of the content. Tables and linked headers can have their own paragraphs, and content inside revision wrappers and text boxes may require XML reads. Use `document.comments` and `document.add_comment` for supported anchored comments.

For a targeted text replacement, edit the existing run when possible. For a match across runs, map the text back to the runs so style, fields and hyperlinks survive. Avoid assigning the whole paragraph's text. Match the existing styles. Use actual numbering for lists and paragraph tab stops for alignment. For tables, keep column widths within the section content area. For images, use `add_picture` with deliberate sizing, preserve the aspect ratio and retain image relationships on a replacement.

When creating a document, set the margins and page geometry deliberately. Set Normal, Heading and list styles before adding content. Use page or section breaks when layout calls for them. Check `is_linked_to_previous` before changing a section's header or footer, as the change can affect other sections. Use Word fields for page numbers and a table of contents; they may need a refresh on open.

## Special OOXML content

Open only the parts the task needs and preserve the other archive entries, relationship IDs, namespaces and content types. Revisions need special handling for `w:ins`, `w:del`, `w:moveFrom`, `w:moveTo` and property-change tags. Read deleted text separately. Accepting changes retains content from insertions and move destinations, removes deletion and move-source bodies, and keeps the current properties while discarding their change history. Paragraph-mark or section revisions can require additional changes. Confirm the intended range and keep unrelated revisions and comments.

For footnotes, endnotes, hyperlinks, anchored pictures, comments and custom metadata, verify that the referenced parts and IDs remain consistent. Retain `xml:space="preserve"` where leading and trailing spaces matter.

## Confirm the output

Run `ZipFile.testzip()`, reparse changed XML, reopen the document and compare the requested text, styles, relationships and document structure. Render the relevant pages in an available document application when layout, clipping or pagination matters. Structural inspection alone cannot establish a page's appearance.
