# Browser download jobs

Use `chrome.downloads.search({ id })` to track a known download. Narrow a list with `query`, `filename`, `mime`, `url` or `state` and use `limit` or `orderBy` for a compact result. Filename and URL regular expressions, time ranges and byte-count ranges are available when a simple query is insufficient.

`chrome.downloads.download({ url, filename, saveAs, conflictAction })` starts a download and gives you an ID. Use that ID with `pause`, `resume` or `cancel`. Optional request overrides are `method`, `headers` and `body`. Confirm the file reached `complete` before reporting success. `erase(query)` clears matching history entries while leaving files on disk.
