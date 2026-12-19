---
name: proton-pass
description: "Fill a sign-in with the user's Proton Pass browser extension."
---

# Proton Pass sign-in

Focus the site's username or password input and snapshot after the inline Proton Pass picker has time to appear. Select the entry that belongs to the current site and account. Ask the user to unlock Proton Pass if it is locked and this session has no supported unlock helper.

Where `externalPasswordManagers` is available, first call `externalPasswordManagers.list()` to check for a saved unlock credential for `proton-pass`. Use `chrome-extension://ghmbeldphafepmbegfdlkpapadhbakde/popup.html` only to unlock. Snapshot the extension tab and pass the actual editable field reference to `externalPasswordManagers.autofillUnlockPassword(unlockTab, 'proton-pass', fieldRef)`. Check that the vault opened. On failure, hand off instead of submitting the same credential again.

Close the unlock tab and fill from the site's picker. If the picker fails to return, reload the sign-in page and focus the field again. Check that the selected Proton Pass entry matches both the site and its intended account. Keep the vault credential out of chat and script output.
