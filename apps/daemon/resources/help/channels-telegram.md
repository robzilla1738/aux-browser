# Connect Aux to Telegram

Aux reads your bot's messages from your Mac by long polling. Nothing needs a public URL. You need one bot token from @BotFather.

## 1. Create the bot

1. In Telegram, open a chat with [@BotFather](https://t.me/BotFather) (check the blue verified mark).
2. Send `/newbot`. Give it a display name, then a username that ends in `bot` (for example `my_aux_bot`). Usernames can't be changed later.
3. BotFather replies with the token. It looks like `123456789:AA…`. Keep it secret: anyone with it controls the bot.

## 2. Let it work in groups

Aux refuses a bot that can't join groups or read group messages, so change two settings first:

1. Send `/mybots`, pick the bot, then **Bot Settings**.
2. **Allow Groups?** → **Turn groups on** (the same as `/setjoingroups` → Enable).
3. **Group Privacy** → **Turn off** (the same as `/setprivacy` → Disable).

With privacy on, a bot in a group only sees commands, replies to it and a few service messages, so mentions in a normal message would never reach Aux. Telegram applies the privacy change only to groups the bot joins afterward: if the bot is already in a group, remove it and add it again. A bot that is a group admin sees every message either way.

Even with privacy off, Aux answers in groups only when someone mentions it, unless you change the connection's policy.

## 3. Connect it in Aux

1. Open **Settings › Channels**, choose **Telegram** and **I'll do it myself**.
2. Paste the token, choose a Project if you want one, and click **Submit**.
3. Open your bot in Telegram and send it a message. The first message from someone new is a pairing request: approve it under the connection's **Pairing** tab in Settings › Channels.

Aux registers its commands with Telegram when it connects: `/new`, `/model`, `/effort`, `/sessions` and `/usage`. `/model`, `/effort` and `/sessions` answer with buttons: tap one to choose. Only the person who sent the command can tap them. `/usage` shows how much of the chat's context is used and, for a plan that reports it, its usage limits.

Pairing someone lets them use the bot. It does not let them approve others: only you approve pairing requests, in Aux, unless you set someone to Admin on the connection's Pairing tab in Settings › Channels. Files sent to the bot are saved with the chat (the first 10 of a message, 20 MB each, 50 MB together). A voice note arrives as an audio file: Aux does not transcribe it on its own. When Aux needs an answer or an approval for something you asked, it asks in the same conversation. You can also answer it in the Aux app or on your phone; the bot then carries on.

## Troubleshooting

- **telegram_privacy_mode**: Group Privacy is still on. Turn it off in BotFather, then click **Reconnect** in the connection's **Options**.
- **telegram_groups_disabled**: turn **Allow Groups?** on in BotFather, then click **Reconnect** in the connection's **Options**.
- **Unauthorized**: the token is wrong or was revoked (`/revoke` in BotFather makes a new one). Paste the current token.
- **Conflict: terminated by other getUpdates request**: another program is reading the same bot. A bot token can feed only one reader at a time, so stop the other one or make a separate bot for Aux. Aux removes any webhook the bot had when it connects.

## For Aux: setting this up for the user

````text
You are setting up a Telegram bot so the user can talk to Aux from Telegram. Bots are made by chatting with @BotFather, inside the user's own Telegram account, so the user does most of this. Guide them one step at a time and wait for each answer.

1. Ask the user to open a chat with @BotFather in Telegram (https://t.me/BotFather, the verified account) and send /newbot.
2. Help them choose a display name and a username that ends in "bot". Usernames are permanent.
3. BotFather then replies with the bot token. Tell the user not to paste the token into this chat.
4. Ask them to send /mybots, pick the new bot, open Bot Settings, set "Allow Groups?" to "Turn groups on", and set "Group Privacy" to "Turn off". Aux refuses to connect until both are done. If the bot is already in a group, they must remove it and add it again for the privacy change to apply there.
5. Ask them to open Settings › Channels in Aux, choose Telegram, then "I'll do it myself", paste the token and click Submit.
6. When the connection shows Connected, suggest they message the bot, then approve the pairing request under the connection's Pairing tab.

If the connection shows an error, read it to the user and use the Troubleshooting section of this guide.
````
