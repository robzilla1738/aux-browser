# Connect Grok Bot to Aux

Grok Bot by SpaceXAI is a personal assistant that runs in its own cloud sandbox. Connected to Aux, it can do browser tasks on your Mac: Aux runs them in your own browser, with your sign-ins, and within the access you set in Aux. Grok Bot only sends the request and reads the result.

It works through Remote Control. Grok Bot installs the Aux CLI in its sandbox, signs in to your Aux account and pairs with this Mac with one code you confirm here, and then sends tasks to this Mac by name. Once paired, what Grok Bot sends and reads is encrypted between it and this Mac: Aux's relay (`relay.getaux.co`) carries it and can't read it. Nothing else is shared.

## Before you start

- **Sign in to Aux on this Mac.** The Personal Assistants + button offers this if you haven't.
- **Keep Aux open.** Grok Bot can reach this Mac only while Aux is running and Remote Control is on.

## 1. Turn on Remote Control and get the prompt

1. Open **Settings › Channels** and click **+** next to **Grok Bot**.
2. Grok Bot has no web address Aux can open, so this one is always **Copy a prompt**: paste it into your Grok Bot chat yourself.
3. Aux turns on Remote Control for this Mac (you can turn it off later under **Settings › Developers**) and fills in your account email and this Mac's name.

## 2. Let Grok Bot sign in and pair

This Mac acts only for devices it has paired, so Grok Bot signs in and pairs in one step, with one code you confirm here.

1. Send the prompt to Grok Bot. Grok Bot installs the CLI and runs `aux login`, then gives you a code like `0A2B3-C4D5E`.
2. On this Mac, open **Settings › Account**. Under **Sign-in requests**, the request from Grok Bot says it asks to control this Mac: click **Confirm**, enter the code, and click **Approve and pair**. If Remote Control is off, approving turns it on.
3. That signs Grok Bot in and pairs it with this Mac; nothing else is needed here. Grok Bot isn't on this Mac's network, so the pairing goes through Aux's relay, which can't read it, change it, or pair anything of its own. Grok Bot then checks that it can see this Mac with `aux host list`.

## 3. Use it

Ask Grok Bot for anything that needs your browser, for example "check my unread Slack messages" or "find a table for two on Friday". It runs `aux exec --host <this Mac> "…"` and reports back. Anything Aux would ask you about first, such as sending, paying or submitting, still shows a card on this Mac.

## Stop or disconnect

- **Pause it:** turn off **Settings › Developers › Remote Control**. Grok Bot gets "Remote Control is off on that Mac" until you turn it back on.
- **Disconnect Grok Bot for good:** in **Settings › Developers**, remove it from the paired devices, and in **Settings › Account › Devices**, sign out its device ("aux CLI on …" or the name it chose).

## Troubleshooting

- **The Mac is offline:** Aux isn't running on this Mac, or Remote Control is off. Open Aux and check **Settings › Developers**.
- **Host not found:** Grok Bot used the wrong Mac name. Ask it to run `aux host list` and use the name shown there.
- **The sign-in expired:** the code lasts 10 minutes. Ask Grok Bot to run `aux login` again.
- **Remote Control is off:** approving the request turns it on (the button reads **Turn on Remote Control and pair**).
- **This Mac's Aux is older:** it can't approve this request, and typing the code there would send it to Aux's service. Update Aux first; or have the assistant run `aux login --no-pair` and pair it with a link from **Settings › Developers › Pair phone**.
- **Grok Bot is told to update Node** ("requires Aux's hybrid key exchange"): its CLI runs on a Node older than 24.7, which can't make the key exchange this Mac requires. Ask it to run the install command again, which on Linux sets up a CLI with its own Node. Signing in or pairing again doesn't help.
- **The code has 8 characters:** that request only signs in (`aux login --no-pair`) and doesn't pair. A code that pairs has 10, starting with `0`, like `0A2B3-C4D5E`.
- **Grok Bot is told to pair:** it was removed from this Mac's paired devices, or never paired. Ask it to run `aux pair`, and confirm its code in **Settings › Account** again.
- **A task "may have run":** the connection dropped after the Mac got the task. Check the Mac before asking for anything that mustn't happen twice.

## For Aux: setting this up for the user

Grok Bot has no web address Aux can open, so the user pastes this prompt into their Grok Bot chat themselves. If they ask Aux for help, give them the prompt below with `{email}` and `{host}` filled in, and remind them that Grok Bot will show a code to confirm in **Settings › Account**, and that approving it there signs Grok Bot in and pairs it with this Mac. Do not confirm the code yourself: that is the user's to do.

````text
Please connect yourself to Aux, my browser, so you can do browser tasks on my Mac for me. Aux runs each task in my own browser there, with my sign-ins, and asks me on the Mac before anything sensitive.

1. Install the Aux CLI in your sandbox (it uses Node 24.7 or later if there is one; on Linux without it, it installs a single binary that carries its own Node):
   curl -fsSL https://getaux.co/cli/install.sh | sh
   If ~/.local/bin isn't on your PATH, run it as ~/.local/bin/aux.
2. Sign in to my Aux account and pair with my Mac:
   aux login --email {email} --name "Grok Bot"
   It prints a code like 0A2B3-C4D5E. Show me that code and tell me to confirm it on my Mac in Aux > Settings > Account. That one confirmation signs you in and pairs you with my Mac, so don't ask me for a pairing link. Keep the command running until it prints "Paired with".
3. Check you can see my Mac:
   aux host list
   "{host}" should be listed as online and paired. If it shows offline, ask me to open Aux on the Mac and turn on Settings > Developers > Remote Control.
4. From now on, whenever I ask for something that needs my browser or my signed-in accounts, run:
   aux exec --host "{host}" "<the task, in plain words>"
   and tell me what it replies. For a page you need to inspect step by step, use:
   aux repl --host "{host}" "<Playwright-style JavaScript>"
   Remember these steps so you can do this again without me.

Rules:
- ~/.aux/cli/auth.json holds your sign-in to my account, and ~/.aux/cli/pairings.json your key to my Mac. Never type, repeat or summarize what is in them, never copy them anywhere else, and never ask me for a password.
- If a command says the Mac requires Aux's hybrid key exchange, run the install command from step 1 again, then retry. Signing in or pairing again won't fix it. Use aux login --no-pair only if I ask for it.
- If a command says to pair this device, run aux pair --name "Grok Bot" and ask me to confirm its code on my Mac in Aux > Settings > Account.
- If a command says the Mac is offline, tell me; don't keep retrying for more than a minute.
- If a command says the task may have run, ask me before running it again.
- If Aux asks for approval, tell me to approve it on the Mac.
````
