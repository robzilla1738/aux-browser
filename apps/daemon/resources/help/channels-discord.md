# Connect Aux to Discord

Aux connects to Discord's Gateway from your Mac. Nothing needs a public URL. You need three values from one Discord application: the bot token, the application ID and the public key.

## 1. Create the application

1. Open the [Discord Developer Portal](https://discord.com/developers/applications) and click **New Application**. Name it (for example `Aux`), accept the terms and click **Create**.
2. On **General Information**, copy the **Application ID** (a long number) and the **Public Key** (64 hex characters).
3. Leave **Interactions Endpoint URL** empty. Aux receives button clicks over the Gateway, and Discord stops sending them there once a URL is set.

## 2. Set up the bot

1. Open **Bot**.
2. Click **Reset Token**, confirm, and copy the token. Discord shows it once; reset it again if you lose it.
3. Under **Privileged Gateway Intents**, turn on **Message Content Intent** and click **Save Changes**. Aux refuses to connect without it.
4. Optional: turn off **Public Bot** so only you can add it to servers.

## 3. Invite the bot to your server

Open this link with your application ID in place of `APPLICATION_ID`, pick a server you manage and click **Authorize**:

```text
https://discord.com/oauth2/authorize?client_id=APPLICATION_ID&scope=bot&permissions=326417632320
```

`326417632320` grants what Aux uses: View Channels, Send Messages, Send Messages in Threads, Create Public Threads, Manage Threads (to name the threads it starts), Embed Links, Attach Files, Read Message History and Add Reactions. To build the same link in the portal, open **OAuth2 › URL Generator**, tick the `bot` scope and those permissions. Aux doesn't use slash commands, so `applications.commands` isn't needed.

## 4. Connect it in Aux

1. Open **Settings › Channels**, choose **Discord** and **I'll do it myself**.
2. Paste the bot token, the application ID and the public key, choose a Project if you want one, and click **Submit**.
3. Mention the bot in a channel, or DM it (you need to share a server with it). The first message from someone new is a pairing request: approve it under the connection's **Pairing** tab in Settings › Channels.

In a server channel Aux answers in a thread it starts on your message, and names the thread after the chat. If it cannot start one (it needs Create Public Threads), it answers in the channel.

Pairing someone lets them use the bot. It does not let them approve others: only you approve pairing requests, in Aux, unless you set someone to Admin on the connection's Pairing tab in Settings › Channels. Files sent to the bot are saved with the chat (the first 10 of a message, 20 MB each, 50 MB together). A voice note arrives as an audio file: Aux does not transcribe it on its own. When Aux needs an answer or an approval for something you asked, it asks in the same conversation. You can also answer it in the Aux app or on your phone; the bot then carries on.

## Troubleshooting

- **discord_message_content_intent** or **Disallowed intents**: turn on Message Content Intent on the **Bot** page, save, then click **Reconnect** in the connection's **Options**.
- **discord_application_mismatch** or **discord_public_key_mismatch**: the application ID or public key isn't from the same application as the token. Copy both from that application's **General Information**.
- **Authentication failed**: the token is wrong or was reset. Reset it again and paste the new one.
- The bot is online but silent in a channel: it needs View Channels and Read Message History there, and someone has to mention it unless the connection's policy says otherwise.

## For Aux: setting this up for the user

````text
You are setting up a Discord bot so the user can talk to Aux from Discord. Work in the user's browser, where they are signed in to Discord. Ask before anything you are unsure about, and never invent values.

1. Open https://discord.com/developers/applications in a new tab. If the user isn't signed in, ask them to sign in and wait.
2. Click "New Application", name it Aux (or a name the user picks), and ask the user to accept Discord's terms and click Create themselves.
3. On "General Information", leave "Interactions Endpoint URL" empty. Note that the Application ID and Public Key are shown here.
4. Open "Bot". Under "Privileged Gateway Intents", turn on "Message Content Intent" and click "Save Changes".
5. Ask the user to click "Reset Token" and confirm it themselves, so the bot token appears on screen.
6. Build the invite link https://discord.com/oauth2/authorize?client_id=<Application ID>&scope=bot&permissions=326417632320 with the Application ID from General Information, open it in a new tab, and ask the user to choose their server and click Authorize themselves.
7. Ask the user to open Settings › Channels in Aux, choose Discord, then "I'll do it myself", and paste the bot token, the Application ID and the Public Key. Never type, repeat or summarize the token in this chat, and never paste it anywhere else. The Application ID and Public Key aren't secret, so you may read them to the user.
8. When the connection shows Connected, suggest they mention the bot in a channel, then approve the pairing request under the connection's Pairing tab.

If Discord shows an error or the connection reports one, tell the user exactly what it said and use the Troubleshooting section of this guide.
````
