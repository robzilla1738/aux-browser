---
name: bitwarden
description: "Fill a sign-in with the user's Bitwarden browser extension."
icon: "/builtin-skills/v1/bitwarden.svg"
---

# Bitwarden sign-in

Focus the site's username or password input and snapshot after the inline Bitwarden picker has time to appear. Select the entry that belongs to the current site and account. Ask the user to unlock Bitwarden if it is locked and this session has no supported unlock helper.

Where `externalPasswordManagers` is available, first call `externalPasswordManagers.list()` to check for a saved unlock credential for `bitwarden`. Use `chrome-extension://nngceckbapebfimnlniiiahkandclblb/popup/index.html` only to unlock. Snapshot the extension tab and pass the actual editable field reference to `externalPasswordManagers.autofillUnlockPassword(unlockTab, 'bitwarden', fieldRef)`. Check that the vault opened. On failure, hand off instead of submitting the same credential again.

Close the unlock tab and fill from the site's picker. If the picker fails to return, reload the sign-in page and focus the field again. The inline menu may also appear as a small icon or a frame labeled Bitwarden. Keep the vault credential out of chat and script output.
