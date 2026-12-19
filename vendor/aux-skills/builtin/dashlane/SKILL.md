---
name: dashlane
description: "Fill a sign-in with the user's Dashlane browser extension."
icon: "/builtin-skills/v1/dashlane.svg"
---

# Dashlane sign-in

Focus the site's username or password input and snapshot after the inline Dashlane picker has time to appear. Select the entry that belongs to the current site and account. Ask the user to unlock Dashlane if it is locked and this session has no supported unlock helper.

Where `externalPasswordManagers` is available, first call `externalPasswordManagers.list()` to check for a saved unlock credential for `dashlane`. Use `chrome-extension://fdjamakpfbbddfjaooikfcpapjohcfmg/index.html` only to unlock. Snapshot the extension tab and pass the actual editable field reference to `externalPasswordManagers.autofillUnlockPassword(unlockTab, 'dashlane', fieldRef)`. Check that the vault opened. On failure, hand off instead of submitting the same credential again.

Close the unlock tab and fill from the site's picker. If the picker fails to return, reload the sign-in page and focus the field again. The Dashlane icon beside an input can open the menu when it is collapsed. Keep the vault credential out of chat and script output.
