# Connect Aux to Slack

Aux talks to Slack from your Mac over Socket Mode. Nothing needs a public URL. You need two tokens from one Slack app: a bot token (`xoxb-…`) and an app-level token (`xapp-…`).

## 1. Create the app from this manifest

1. Open [api.slack.com/apps](https://api.slack.com/apps) and click **Create New App**, then **From a manifest**.
2. Pick the workspace and paste this manifest (YAML):

```yaml
display_information:
  name: Aux
  description: Your Aux agent, in Slack.
features:
  app_home:
    home_tab_enabled: false
    messages_tab_enabled: true
    messages_tab_read_only_enabled: false
  bot_user:
    display_name: Aux
    always_online: true
  agent_view:
    agent_description: Ask Aux to research, browse and get things done on your Mac.
oauth_config:
  scopes:
    bot:
      - app_mentions:read
      - assistant:write
      - channels:history
      - channels:read
      - chat:write
      - files:read
      - files:write
      - groups:history
      - groups:read
      - im:history
      - im:read
      - im:write
      - mpim:history
      - mpim:read
      - reactions:read
      - reactions:write
      - users:read
settings:
  event_subscriptions:
    bot_events:
      - app_mention
      - message.channels
      - message.groups
      - message.im
      - message.mpim
      - member_joined_channel
      - app_home_opened
      - app_context_changed
      - agent_session_stopped
      - agent_session_title_changed
  interactivity:
    is_enabled: true
  org_deploy_enabled: false
  socket_mode_enabled: true
  token_rotation_enabled: false
```

3. Click **Create**.

Aux checks the bot token's scopes when you connect, and refuses one that is missing any of these: `assistant:write`, `chat:write`, `im:write`, `reactions:write`, `users:read`, `files:read`, `files:write`, `channels:read`, `channels:history`, `groups:read`, `groups:history`, `im:history`, `mpim:read`, `mpim:history`. The others in the manifest let it see mentions, DMs and reactions.

## 2. Make the app-level token

1. Open **Basic Information** and scroll to **App-Level Tokens**.
2. Click **Generate Token and Scopes**, name it (for example `aux-socket`), add the `connections:write` scope and click **Generate**.
3. Copy the token. It starts with `xapp-`.

Socket Mode is already on from the manifest. If it isn't, turn on **Enable Socket Mode** under **Socket Mode**.

## 3. Install the app and copy the bot token

1. Open **Install App** (or **OAuth & Permissions**) and click **Install to** your workspace, then **Allow**.
2. Copy the **Bot User OAuth Token**. It starts with `xoxb-`.

If you change scopes later, reinstall the app so the bot token picks them up.

## 4. Connect it in Aux

1. Open **Settings › Channels**, choose **Slack** and **I'll do it myself**.
2. Paste the bot token and the app token, choose a Project if you want one, and click **Submit**.
3. In Slack, DM the bot or invite it to a channel (`/invite @Aux`) and mention it. The first message from someone new is a pairing request: approve it under the connection's **Pairing** tab in Settings › Channels.

Pairing someone lets them use the bot. It does not let them approve others: only you approve pairing requests, in Aux, unless you set someone to Admin on the connection's Pairing tab in Settings › Channels. Files sent to the bot are saved with the chat (the first 10 of a message, 20 MB each, 50 MB together). A voice note arrives as an audio file: Aux does not transcribe it on its own. When Aux needs an answer or an approval for something you asked, it asks in the same conversation. You can also answer it in the Aux app or on your phone; the bot then carries on.

## Troubleshooting

- **missing_scope**: add the scope Aux names in the manifest (or under **OAuth & Permissions › Scopes**), then reinstall the app and paste the new bot token.
- **invalid_auth** or **not_authed**: the bot token is wrong or was revoked. Copy it again from **OAuth & Permissions**.
- **Never connects**: the app token needs `connections:write`, and Socket Mode must be on.
- The bot doesn't answer in a channel: invite it to the channel first, and mention it unless the connection's policy says otherwise.

## For Aux: setting this up for the user

````text
You are setting up a Slack bot so the user can talk to Aux from Slack. Work in the user's browser, where they are signed in to Slack. Ask before anything you are unsure about, and never invent values.

1. Open https://api.slack.com/apps in a new tab. If the user isn't signed in, ask them to sign in and wait.
2. Click "Create New App", then "From a manifest". If more than one workspace is offered, ask the user which one to use.
3. Choose the YAML tab and replace its contents with the manifest in step 1 of this guide, exactly as written. Click Next, then Create.
4. Open "Basic Information", scroll to "App-Level Tokens" and click "Generate Token and Scopes". Name it aux-socket, add the scope connections:write and click Generate. Leave the token on screen.
5. Open "Install App" and click "Install to <workspace>". Slack then shows a permission screen: ask the user to review it and click Allow themselves. Wait until they have.
6. Open "OAuth & Permissions" so the "Bot User OAuth Token" (xoxb-…) is on screen.
7. Tell the user the app is ready, and ask them to open Settings › Channels in Aux, choose Slack, then "I'll do it myself", and paste the Bot User OAuth Token and the App-Level Token from these pages. Never type, repeat or summarize either token in this chat, and never paste them anywhere else.
8. When the user says the connection shows Connected, suggest they DM the bot to try it, and tell them to approve the pairing request under the connection's Pairing tab.

If Slack rejects the manifest or reports a missing scope, tell the user exactly what Slack said and stop.
````
