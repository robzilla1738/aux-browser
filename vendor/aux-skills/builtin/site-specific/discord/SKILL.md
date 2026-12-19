---
name: discord
siteSpecific: true
description: "Navigate Discord servers, channels, direct messages and threads in the web app."
icon: "/builtin-skills/v1/discord.svg"
autoInject:
  url:
    - discord.com
---

# Discord in the browser

Start at `https://discord.com/channels/@me` for DMs or use an existing `/channels/<server>/<channel>` link. Confirm that the selected server and channel agree with the task. The Quick Switcher (`Cmd/Ctrl+K`) can narrow by `*` server, `@` DM, `#` text channel or `!` voice channel. Verify the destination after using any invite link.

`F6` and `Shift+F6` move focus among regions. A focused message may offer `R` to reply, `E` to edit, `P` to pin, `+` for reactions and `Q` to quote. Use message actions on the identified row, and recheck the thread and draft before committing. `Escape` returns focus to the compose area.
