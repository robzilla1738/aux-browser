# Find a browser tab

Use `chrome.tabs.get(tabId)` for a known tab or `query({ currentWindow: true })` for the current window. Filters include `windowId`, `active`, `pinned`, `groupId`, `index`, `audible`, `discarded`, `title` and `url`. The URL filter accepts one pattern or several.

For work within a page use the Aux page handle. Use `openTab(url)` and `closeTab(page)` for task tabs. Changes made through an attached user tab affect the real tab.
