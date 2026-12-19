# Aux Link development server

Run `node tools/test-link.mjs` from `apps/ios` to exercise pairing, tab state, approval, browsing, page reading and reconnect against a short-lived loopback server. The test creates its own temporary identity, web page and invitation.

For an interactive Simulator session, run the following from the same directory.

```sh
node tools/aux-link-dev-server/server.mjs --host 127.0.0.1 --no-bonjour --port 21531
```

In the development app, open Aux Link and paste the single-use invitation printed by the server. The invitation expires after ten minutes. Keep its contents and the ignored `.state` folder local. Stop the process with Control-C. Use `--state-dir` with a fresh directory when you want a new test identity.

The browser state and agent replies are synthetic. An interactive page read can fetch the requested URL. Use a controlled page. Production Mac connections use [Remote Control](../../docs/aux-link-v1.md).
