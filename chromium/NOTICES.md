# Native source notices

The repository's [Apache License 2.0](../LICENSE) governs original Aux contributions where no separate terms apply. Existing license grants remain in effect. Keep source notices with their files and consult [the file inventory](licenses/coverage.json) for the affected paths. Paths there refer to the resulting Chromium tree. Several notices can apply to one path.

| Material | Applicable text |
| --- | --- |
| Chromium, including Chromium-style BSD headers referring to the source root | [Chromium license](licenses/chromium.txt) |
| DevTools frontend | [DevTools license](licenses/devtools.txt) |
| Lucide vectors and applicable Feather artwork | [Lucide ISC and Feather MIT licenses](licenses/lucide.txt) |
| Chat and library components | [T3 Code MIT license](licenses/t3code.txt) |
| Library swipe and window state components | [OpenCode MIT license](licenses/opencode.txt) |
| Node-API headers from [Node.js 26.5.0](https://nodejs.org/dist/v26.5.0/node-v26.5.0.tar.xz) | [Node.js notices](licenses/node.txt) |
| Aux filtering engine | [Component BSD license](tree/overlay/components/aux_adblock/LICENSE) |

### MIT component credits

The [file inventory](licenses/coverage.json) maps source paths to the applicable license texts. The following upstream identifiers document the covered components.

- [T3 Code](licenses/t3code.txt) covers `SidebarProjectFolderHeader`, `resolveThreadStatusPill`, the two sidebar groupings and `resolveSidebarFolderDot` in `apps/web/src/components/Sidebar.logic.ts`. The chat rows also use the drag behavior from `Sidebar.drag.ts` and the `useThreadIntentPrefetch` hook. The undo plan comes from `packages/client-runtime/src/state/threadUndo.ts`.
- OpenCode covers `Spring` in `packages/ui/src/motion/spring.ts`, `panelSpring` and `panelOpacity` in `packages/app/src/shell/panel-motion.ts`, and the background-service machine in `packages/desktop/src/main/service/background-service-machine.ts`.

Chromium and DevTools are modified by the per-file diffs. Preserve the original notices in the pinned source, including file-specific Blink and WebKit notices. A `//LICENSE` reference inside these native sources resolves against the source root after applying the overlay. Lucide drawings retain the original artwork terms when represented as Chromium path commands. The Aux mark uses the two paths from [the canonical artwork](../assets/brand/arch-mark.svg). Confirm branding permissions separately before distributing artwork or binaries.

The inventory records source notices for this delta. Binary distribution requires an additional credits pass over the dependencies actually included in that build. Retain applicable license texts, copyright statements, disclaimers and modification notices with redistributions.

### Calendar calculations and WebKit

The calendar preview in `chrome/browser/ui/views/frame/aux_app_preview_model.cc` uses the civil date algorithms by [Howard Hinnant](https://howardhinnant.github.io/date_algorithms.html). The chat bubble and organization controls use artwork covered by the [Lucide and Feather notices](licenses/lucide.txt). The [WebKit bridge](../apps/webkit-support/README.md) links against Apple system frameworks. The updater integration imports Sparkle headers. Supply the framework and its notices separately when building an updater.

### Audio loopback

The `LoopbackAudioInputIPC` implementation in `chrome/browser/aux/aux_audio_brain_mac.mm` shares portions with Chromium’s [media recorder](https://chromium.googlesource.com/chromium/src/+/f26d35916422bec2c3e3f8447eb6ecd068c43095/content/browser/devtools/protocol/media_recorder.cc). Copyright 2026 The Chromium Authors. See the [Chromium BSD license](licenses/chromium.txt).

### Native artwork

The Aux mark was created with Arrow by QuiverAI. The [1024-unit source](../assets/brand/arch-mark.svg) preserves both paths and the original credit. The product logos, app icon, alternate icons, store bag and welcome illustration use this mark. The icon catalog uses a single tile. Its related deletion patches remove eight stock layers from the pinned source.

The fallback page and pinned tab globes use Chromium’s 2026 `chrome/app/vector_icons/globe.icon`. The sidebar profile controls use Chromium’s 2023 `account_circle_chrome_refresh_old.icon` and 2026 `account_box.icon` in that directory. The [Chromium BSD terms](licenses/chromium.txt) apply to those paths.

The sidebar ghost and WebUI search, selection and check marks use [Lucide and Feather](licenses/lucide.txt) artwork. Aux keeps its own stroke widths, colors and dimensions. The search handle spans 4.3 units on each axis.
