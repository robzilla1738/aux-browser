---
name: nordpass
description: "Fill a sign-in with the user's NordPass browser extension."
---

# NordPass sign-in

Focus the site's username or password input and snapshot after the inline NordPass picker has time to appear. Select the entry that belongs to the current site and account. Ask the user to unlock NordPass if it is locked and this session has no supported unlock helper.

Where `externalPasswordManagers` is available, first call `externalPasswordManagers.list()` to check for a saved unlock credential for `nordpass`. Use `chrome-extension://eiaeiblijfjekdanodkjadfinkhbfgcd/app.html` only to unlock. Snapshot the extension tab and pass the actual editable field reference to `externalPasswordManagers.autofillUnlockPassword(unlockTab, 'nordpass', fieldRef)`. Check that the vault opened. On failure, hand off instead of submitting the same credential again.

Close the unlock tab and fill from the site's picker. If the picker fails to return, reload the sign-in page and focus the field again. If the extension opens to biometrics, switch to its master-password screen. Hand Nord Account sign-in, MFA and PIN prompts back to the person. Keep the vault credential out of chat and script output.
