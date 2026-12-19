# Command bar paste on macOS

Open a development build as described in [the manual checks](README.md). Copy `https://example.test/search` before opening it, and never submit the address.

1. Open a full-page chat with Shift-Command-E. The first time you open the command bar, press Command-T and then Command-V at once. After the results appear, type `x`. Select all and copy: the pasteboard holds `https://example.test/searchx`, and the chat draft is still empty.
2. Dismiss the bar and copy the original URL again. Press Command-T, click the magnifier and paste: the field holds one copy of the URL. Repeat from the sidebar's New Tab row, the left padding of the field and Edit → Paste.
3. Select only `search` in the address. Click the magnifier, paste `café 站`, then undo: check the prefix, the replacement and the restored original. Click in the middle of the text and type to check where the caret lands.
4. Press Shift-Tab to reach Ghost. Dismiss with Escape, reopen and paste at once: the field receives the paste. A direct click on Ghost and a click on a result still do their actions.
5. Repeat step 1 after switching to a Space with separate sign-ins, after a restart and over a webpage. With Command-L, paste replaces the prefilled address. With a composing input method, Return accepts the composition before it commits a result.

The first opening exercises the native editor while the command page starts; a later opening can reuse its document. A screenshot of the pasted value alone misses a selection that the next keystroke would overwrite.
