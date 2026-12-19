---
name: apple-passwords
description: "Use Apple's Passwords app for an Apple or iCloud account login or verification code on a Mac."
icon: "/builtin-skills/v1/apple-password.jpg"
autoInject:
  keywords: ["Apple Passwords", "iCloud Passwords", "Passwords app", "apple password", "icloud password"]
---

# Apple Passwords

Use the Mac's visible Passwords or AutoFill controls where offered. Keep the selected website and username in view. If Aux needs the person to authenticate, hand off that step and continue after the browser shows that the sign-in succeeded. Avoid copying secrets into chat, logs, or code.

Some sessions may expose an `applePasswords` helper. Call `capabilities()` first. `listLogins(url)` shows matching usernames without revealing passwords. `autofillLogin(page, { url, username, usernameField, passwordField, submit })` can fill a matching login using fresh field references. `getOtps(url)` is for a requested verification step, and `getPasswords(url, username)` is for an explicit request to retrieve a password. Notify the person before invoking any call that can display Apple authorization UI. If setup is needed and offered, `requestAuth()` starts it and `verifyAuth(pin)` takes the setup PIN from macOS.

A save through `saveLogin(page, { usernameField, passwordField })` needs a clear request and account match. Check whether the same site and username already exist before replacing a password. Check the resulting state before repeating a save that lost its response. Do not retry an interrupted approval or attempt a save in a private session.
