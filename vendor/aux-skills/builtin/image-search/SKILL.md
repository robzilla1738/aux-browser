---
name: image-search
description: "Find images or thumbnails by subject, source, size, appearance or reuse criteria."
icon: "/builtin-skills/v1/image-search.jpg"
autoInject:
  keywords: ["image search", "images", "photo search", "google images", "thumbnail"]
---

# Finding images

Search for a specific subject and include the intended use, material or viewpoint when it changes what to show. Use the image search control in a browser or `imageSearch.search(query, options)` if offered in the current REPL. Narrow with `limit`, `safeSearch`, `size` (large, medium, icon), `color`, `type` (animated, clipart, lineart), `license` (creativeCommons or commercial) or `time`. Open the original source `pageUrl` when you need context, attribution or license terms. A filtered result's `licensable` hint is not proof of rights.

Use `imageUrl` for the original file where present and `thumbnailUrl` for a quick preview. `width`, `height` and `dominantColor` can help compare candidates. Include the source page with selected results. If the structured search is unavailable or yields inadequate results, use the visible Images tab and verify results there.
