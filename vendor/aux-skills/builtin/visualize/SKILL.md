---
name: visualize
description: "Create an inline Aux card for weather, quotes, scores and trends, or a custom chart, diagram, comparison or interactive result when a visual communicates better than prose."
icon: "/builtin-skills/v1/visualize.jpg"
---

# Visuals in Aux chat

Put a complete HTML document in a fenced `visual` block. Give it a descriptive `<title>` for the expand view. It is rendered in a sandbox whose height follows the content. Use inline CSS and JavaScript, keep the page below roughly 100 KB, and include checked data directly in the file. The frame cannot read chat state or private sites. The frame has no network: inline every script, style and data value. In other channels, share a preview image when a visual block cannot render.

## Design for a message

Keep the background transparent and let the content set the frame height. A viewport-based height can create a resize loop. Use readable labels, honest units, tabular figures, one focal accent and only the comparison series the task needs. At narrow side-panel widths, use flexible rows, container-responsive CSS or redraw with `ResizeObserver`. Give charts a stable height. Show exact values on focus or hover if useful, and provide enough visible information for a static reading. Respect reduced motion. Fit details near the relevant data rather than relying on a detached legend. Use inline SVG for diagrams and charts that benefit from sharp resize behavior.

Aux supplies live theme variables including `--foreground`, `--muted-foreground`, `--background`, `--muted`, `--border`, `--surface-primary`, `--surface-secondary`, `--chart-1` through `--chart-6`, `--font-sans`, `--font-mono`, `--accent`, `--primary`, `--success`, `--destructive` and `--radius`. Avoid fixed hues where they conflict with the theme. For a canvas read variables via computed style and redraw when the theme changes. Browser links open in another tab.

For attached or generated images, use the absolute path inside the current session in a quoted `src` or CSS `url()`. Aux inlines readable session files. A standalone preview tab may not have them. Keep personal data and credentials out of script and markup.

## Cards and time series

For a forecast, quote, score or series in Aux chat, start with the built-in responsive card below. Customize the contents. Use a single lead figure with units and a plain-language change, a short title and a local date or as-of time. Put sources in the reply next to the card. Verify the data first. Label live and provisional values. Keep missing observations distinct from zero. The example is fictional.

```visual
<!doctype html><html><head><title>Daily close</title></head><body>
<article class="aux-card">
  <h2>Example fund</h2><small>Daily close · USD · May 4–6</small>
  <div class="aux-value">$42.50</div><small>Up $2.50 over three days</small>
  <details><summary>Daily values</summary><ol class="aux-trend">
    <li><time>May 4</time><data value="40">$40.00</data></li>
    <li><time>May 5</time><data value="43">$43.00</data></li>
    <li><time>May 6</time><data value="42.5">$42.50</data></li>
  </ol></details>
</article></body></html>
```

For evenly spaced observations in chronological order, Aux draws the interactive trend from that list automatically. Keep the raw number in each `value`, with its formatted value inside `data`. The list remains available under the summary. For irregular intervals or a comparison of series, draw a custom chart with true axis spacing. On a custom chart, show dates at the ends, label the units and put exact point values on hover and keyboard focus. Avoid a label on every point and repeating all the data below the plot by default.

For forecasts and scores, replace the details element with a visible `<ol>` without a class. Give each item a name, a number and optional supporting text, e.g. `<li><time>Monday</time><data>68° / 49°</data><small>Showers after noon</small></li>` or `<li><span>Owls</span><data>28</data></li>`. Include the city and temperature scale for weather, both teams and game status for scores. For a standalone file outside Aux, include the styles and interactions in the file itself.

## Check rendering

For anything more than a small static figure, open a task tab to preview the HTML. Use a temporary stand-in for Aux's theme tokens in the preview. Inspect at side-panel and full-chat widths, with dark and light values as applicable. Inspect interaction or console errors and check labels are legible. Remove the temporary theme and close the task tab when done. Prefer response text that explains the implication or evidence the visual cannot carry.

```visual
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Tickets resolved</title>
  <style>
    .row { display: grid; grid-template-columns: 6ch 1fr 4ch; gap: .75rem; align-items: center; }
    .bar { background: var(--chart-1); height: .8rem; border-radius: .3rem; }
    .row + .row { margin-top: .5rem; }
    .value { font-variant-numeric: tabular-nums; text-align: right; }
  </style>
</head>
<body>
  <div class="row"><span>May</span><div class="bar" style="width:70%"></div><span class="value">42</span></div>
  <div class="row"><span>Jun</span><div class="bar" style="width:90%"></div><span class="value">54</span></div>
</body>
</html>
```
