---
name: lastpass
description: "Fill a sign-in with the user's LastPass browser extension."
icon: "/builtin-skills/v1/lastpass.svg"
---

# LastPass sign-in

Focus the site's username or password input and snapshot after the inline LastPass picker has time to appear. Select the entry that belongs to the current site and account. Ask the user to unlock LastPass if it is locked and this session has no supported unlock helper.

Where `externalPasswordManagers` is available, first call `externalPasswordManagers.list()` to check for a saved unlock credential for `lastpass`. Use `chrome-extension://hdokiejnpimakedhajhdlcegeplioahd/popup.html` only to unlock. Snapshot the extension tab and pass the actual editable field reference to `externalPasswordManagers.autofillUnlockPassword(unlockTab, 'lastpass', fieldRef)`. Check that the vault opened. On failure, hand off instead of submitting the same credential again.

Close the unlock tab and fill from the site's picker. If the picker fails to return, reload the sign-in page and focus the field again. Check that the selected LastPass entry matches both the site and its intended account. Keep the vault credential out of chat and script output.
