---
name: visual-browse
description: "Use a fresh screenshot and viewport input for a browser canvas or other visible target that selectors cannot operate."
icon: "/builtin-skills/v1/visual-browsing.jpg"
---

# Browser work by sight

Use a semantic target when you can identify it with a current snapshot or locator. Use viewport input for a visible part of a canvas, diagram, map, spreadsheet editor, slider or drag handle when those targets expose no reliable selector. Attach to the correct page before getting coordinates. Open and focus the right frame when a modal or floating toolbar is in front.

Use a fresh `page.screenshot()` to locate the point, or `annotatedScreenshot(page)` when you need to relate the visual to a previous snapshot. Display the screenshot in the REPL. After a click or drag, take a new screenshot or use the page state to check what changed. Use references or locators again for later steps that have them.

```js
display(await page.screenshot());
await page.mouse.click(x, y);
console.log((await snapshot(page)).tree);
```

For drag, move to the start, hold the button with `page.mouse.down()`, move to the destination with `page.mouse.move(x, y, { steps })` and release with `page.mouse.up()`. Use `clickCount: 2` for double-click, `page.mouse.wheel(deltaX, deltaY)` to scroll and `page.keyboard.press(chord)` for shortcuts. Ensure you release the button even if movement fails.

If the runtime exposes `cua`, use `getVisibleScreenshot()` against the active page, then `click`, `doubleClick`, `move`, `drag({ path })`, `scroll`, `keypress` or `type` as available. Modifier names include Alt, Control, ControlOrMeta, Meta and Shift. Never reuse coordinates after a scroll, resize or changed layout without checking the image again.
