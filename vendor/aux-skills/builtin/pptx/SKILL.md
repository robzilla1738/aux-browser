---
name: pptx
description: "Create, read or edit PowerPoint PPTX slides, notes, images, tables, charts or their underlying package structure."
icon: "/builtin-skills/v1/pptx.jpg"
---

# PowerPoint files

Open the presentation with the bundled `python-pptx` in the session's shell. For quick slide text and notes, use `python -m markitdown input.pptx` where installed, then confirm the relevant data against the deck. Text extraction misses some image, group, chart and comment content. Use `zipfile` and an XML parser for unsupported OOXML parts, and keep all unrelated parts and relationships. If a shell is unavailable, use the accessible browser editor only when it can deliver the requested result.

## Work from the deck

Check slide size, slide types, layouts, placeholders, notes and objects first. Record shape geometry and formatting for the slides in scope. When editing, use the existing text runs, masters and placeholders. Choose a narrow change over rebuilding the slide from extracted text. Leave chart data and embedded media alone unless requested. For changes involving comments, layout relationships, animations, transitions, groups or slide order, inspect and verify the relevant parts because library support varies.

For a new presentation, decide the audience and main argument before selecting layouts. Set the slide size, master typography, color and grid. Use one clear conclusion per slide with enough space for headings, labels and sources. Use native charts or tables for data others will edit, images at their correct aspect ratio and content-aligned margins across slides. Reuse real theme colors rather than formatting each shape independently. Verify that text contrast holds over all fills.

## Check the delivery file

Save to a separate path unless the requester wants it replaced. Check the ZIP, reopen with `Presentation(path)` and verify slide count, object geometry, affected layouts, themes, image links, notes and chart values as applicable. Inspect a rendered sample of the actual slides, including the densest one. If no renderer is available, report that visual appearance is unverified.
