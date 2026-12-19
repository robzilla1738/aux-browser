---
name: notification-activation
description: "Set up site notifications in Aux and check them through the Inbox or a scheduled routine."
icon: "/builtin-skills/v1/notification-activation.jpg"
autoInject:
  keywords:
    - notification
    - notifications
    - notify me
    - subscribe to notifications
    - alert me when
    - wait for notification
    - 브라우저 알림
    - 푸시 알림
---

# Site notifications

Delivery requires both Aux's permission for the site's origin and push notifications enabled within the site. Work from the page the user chose and verify its host. If the current session has the notification-grant tools, look up that origin with `trpcClient.inbox.getNotificationGrant.query({ origin })` before asking for a grant. On a page exposing `grantNotificationPermission()`, call it only for the origin the user wants to monitor. Otherwise, use the browser's visible permission setting or hand off if it needs the user.

In the site, use Settings, Preferences or the site's notification prompt to enable desktop/browser/push delivery. Leave separate email and SMS switches alone. Confirm the site's enabled state. If its settings still report a block, check the browser's permission and whether the page needs to be reloaded.

For a later check, resolve the intended origin from the current tab, recent work, existing grants or browser history. Ask if there are multiple plausible sites. When the tools are available, `trpcClient.inbox.listNotificationGrants.query()` lists the origins already allowed. Use the exact URL origin as `eventFilter.from` for one site. For a request covering all sources, omit the origin and assess each event against the prompt.

If the user wants monitoring, schedule repeated Inbox checks with `routine_update` and a suitable RRULE. Include the permitted sources, selection criteria and how the user should be told. Keep a cursor or record of delivered event IDs between checks so an item is reported once.
