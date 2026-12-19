# Inspect windows

`chrome.windows.get(windowId)` reads one window. `getCurrent()` is the current execution context's window and `getLastFocused()` is the most recently focused one. Use `getAll()` to list windows. All four accept an optional query object with `populate` to include tabs and `windowTypes` to narrow the result. Use the product's window controls for changes.
