# How Aux fits together

| Component | Responsibility |
| --- | --- |
| [Chromium delta](../chromium) | Browser windows, Spaces and native integration with the pinned Chromium base |
| [WebKit bridge](../apps/webkit-support) | WebKit views, downloads and media events on macOS |
| [Runtime](../scripts/runtime) | Local Node, Python, PDF and recording tools used by the agent |
| [Agent extension](../apps/agent-extension) | Sidebar, browser controls, settings and the extension worker |
| [Daemon](../apps/daemon) | Local agent sessions, provider adapters, tool dispatch, data stores and pairing |
| [Shared modules](../vendor/aux-daemon) | Workspace, channel and browser operations used by the daemon |
| [Computer Use helper](../apps/computer-use-helper) | App-specific native launch, consent UI, voice and Slipstream integration with the [bundled SDK](../packages/computer-use) |
| [Service channel](../packages/service-channel) | Shared wire definitions, public verification material and interoperability vectors |
| [Phone and tablet](../apps/ios) | SwiftUI applications, widgets, sharing and local or paired sessions |
| [Portable CLI](../apps/remote-cli) | Terminal access to a paired Mac and CLI update verification |

## Data and protocols

The extension and daemon communicate over a local bridge. A paired phone or CLI reaches the Mac directly or through a relay. The Mac must approve pairing. The account sync scope includes Spaces, pins and Space bookmarks. Tabs, cookies, passwords and browsing history stay off that synchronization path.

[Procedure definitions](../apps/daemon/src/contract/api.json) describe the router surface. The daemon also owns the [SQLite declarations](../apps/daemon/src/data/schema). Run `pnpm --dir apps/daemon run gen` after editing those inputs. Commit and review the generated tables and DDL. Schema changes require a versioning decision, compatibility tests for existing data and a recovery plan. Check the exported [CLI pairing protocol](../apps/remote-cli/pq-remote.md) and [Link protocol](../apps/ios/docs/aux-link-v1.md) before changing transport behavior.

## Native daemon

The [native host](../apps/daemon/native/owner) starts the local agent, manages its runtime and connects the browser to the Mac helpers. The browser and daemon templates use the same signing team and reject the same retired home directory. You can build the [static libraries](../apps/daemon/native/owner/archives/README.md) from pinned sources. The [link step](../apps/daemon/native/owner/link.py) adds the generated runtime and memory tables. The [Mac app build](../scripts/mac/README.md) runs both.

## Generated contracts

The [daemon definitions](../apps/daemon/scripts/contracts) describe browser commands, helper messages, tool parameters, model choices, settings and shared data types. They use the versions pinned in the daemon lockfile. The [project icon IDs](../apps/daemon/scripts/contracts/project-icons.json) are values saved in project records. Preserve their spelling and order when editing a schema.

Run `pnpm --dir apps/daemon run gen` to rebuild the JSON files and TypeScript tables. Run `node apps/daemon/scripts/generate.mjs --check` at the repository root to check for stale output. Review both the definitions and generated changes before committing.

## Development boundaries

Use the sample workspace and synthetic peers. Public verification roots identify production signers. A development build needs its own storage, signing, provisioning and service configuration before testing a live deployment. The local service fixtures cover contract behavior. They do not implement a production account service, relay or sync backend.
