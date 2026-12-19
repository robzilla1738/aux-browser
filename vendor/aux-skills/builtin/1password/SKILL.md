---
name: 1password
description: "Fill a sign-in with the user's 1Password browser extension."
icon: "/builtin-skills/v1/1password.jpg"
---

# 1Password sign-in

Focus the site's username or password input and snapshot after the inline 1Password picker has time to appear. Select the entry that belongs to the current site and account. Ask the user to unlock 1Password if it is locked and this session has no supported unlock helper.

Where `externalPasswordManagers` is available, first call `externalPasswordManagers.list()` to check for a saved unlock credential for `1password`. Use `chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/popup/index.html` only to unlock. Snapshot the extension tab and pass the actual editable field reference to `externalPasswordManagers.autofillUnlockPassword(unlockTab, '1password', fieldRef)`. Check that the vault opened. On failure, hand off instead of submitting the same credential again.

Close the unlock tab and fill from the site's picker. If the picker fails to return, reload the sign-in page and focus the field again. Return to the original sign-in tab and reload it before focusing the field again. 1Password needs the reload after unlocking. Keep the vault credential out of chat and script output.
