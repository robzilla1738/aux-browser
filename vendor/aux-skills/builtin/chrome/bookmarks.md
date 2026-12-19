# Bookmarks in the active browser profile

For discovery, use `getTree()` for the whole tree, `getChildren(parentId)` for one folder, or `getSubTree(id)` for a subtree. `get(idOrIds)` accepts one ID or a list. `getRecent(count)` looks at recent additions. `search(query)` accepts a string or an object with `query`, `url` or `title`.

Create with `chrome.bookmarks.create({ parentId, title, url, index })`. Omit `url` for a folder. Keep the existing ID when changing `title` or `url` through `update(id, changes)` or moving with `move(id, { parentId, index })`. `remove(id)` handles a leaf or an empty folder. `removeTree(id)` removes descendants too, so use it only for a clear request to discard that whole folder.
