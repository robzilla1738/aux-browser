# Third-party material

The root license applies to original Aux contributions. Preserve upstream copyright, license and notice text when using the components below. Product names identify supported integrations. No endorsement or permission to use another project's marks is implied.

| Component or material | Credits and terms |
| --- | --- |
| Chromium, DevTools, native graphics and browser UI | [Native component notices](chromium/NOTICES.md) and [file coverage](chromium/licenses/coverage.json) |
| Chromium string data | Upstream English and reference translations in [translation-requests.json](scripts/strings/data/translation-requests.json) and the derived translations in [scripts/strings/data/translations](scripts/strings/data/translations) come from Chromium at the pinned revision, under [Chromium's license](chromium/licenses/chromium.txt). |
| Agent UI, workspace operations and provider adapters | [T3 Tools](vendor/aux-daemon/namespaces/T3CODE-LICENSE.txt), [OpenCode and James Long](vendor/aux-daemon/namespaces/OPENCODE-LICENSE.txt), [Nous Research](vendor/aux-daemon/namespaces/HERMES-LICENSE.txt) and [provider notices](apps/daemon/src/provider-cli/THIRD-PARTY-NOTICES.txt) |
| Daemon packages, model catalog and file operations | [Package notices](vendor/aux-daemon/own-layer/packages/THIRD-PARTY-NOTICES.txt), [model notices](vendor/aux-daemon/models/THIRD-PARTY-NOTICES.txt) and [additional texts](apps/daemon/notices) |
| Native daemon | [Node.js 26.5.0](apps/daemon/native/owner/archives/NODE-LICENSE.txt) covers the handle conversions in [AuxFixedBuiltins.inc](apps/daemon/native/owner/src/AuxFixedBuiltins.inc). The [library build](apps/daemon/native/owner/archives/README.md) includes changes to Node.js, libuv and OpenSSL and uses Brotli 1.2.1. |
| PDF module | [PDFium](apps/pdf-module/licenses/PDFium.txt), [zlib](apps/pdf-module/licenses/zlib.txt) and [Node.js](apps/daemon/native/owner/archives/NODE-LICENSE.txt). See the [build inputs](apps/pdf-module/README.md). |
| Mac updater | [Sparkle 2.10.0](https://github.com/sparkle-project/Sparkle/blob/2.10.0/LICENSE) under its MIT terms. [pq-sparkle-2.10.0.patch](scripts/release/pq-sparkle-2.10.0.patch) changes Sparkle's files under the same terms. The verifier and floor broker link [BoringSSL](https://boringssl.googlesource.com/boringssl/+/ea9f3a34c3977144c45d272be81842fd891a0bdb/LICENSE). See the [updater build](scripts/release/pq-release-trust.md#building-the-updater-from-source). |
| Computer Use | [Aux Computer Use](packages/computer-use/NOTICE), [Apache 2.0](packages/computer-use/LICENSE) |
| Terminal | [Ghostty](scripts/release/extension-notices/GHOSTTY-LICENSE.txt), [OpenCode](scripts/release/extension-notices/OPENCODE-LICENSE.txt), [uucode](scripts/release/extension-notices/uucode/LICENSE.md) and [z2d](scripts/release/extension-notices/z2d/LICENSE) ([source](scripts/release/extension-notices/z2d/SOURCE.txt), [MPL 2.0](scripts/release/extension-notices/z2d/COPYING)). [Build inputs](apps/agent-extension/build/ghostty/build.mjs) pin the terminal dependencies. Local patches change background alpha and row height. |
| Icons and QR codes | [Lucide and Feather](vendor/aux-icons/LUCIDE-LICENSE.txt), [LobeHub](scripts/release/extension-notices/LOBEHUB-LICENSE.txt) and [qrcode.react](apps/agent-extension/public/aux/qrcode.react-LICENSE.txt) |
| Typography and mobile artwork | [OpenMono Nerd](apps/agent-extension/src/chat/code/openmono-nerd/NERD-FONTS.md), [OFL](apps/agent-extension/src/chat/code/openmono-nerd/OFL.txt), [Geist](assets/extension-art/Geist-OFL.txt) and [mobile notices](apps/ios/App/Aux/Resources/Fonts/ThirdPartyNotices.txt) |
| Post length and domain tables | twitter-text 3.1.0, Copyright 2011 Twitter, Inc., [Apache 2.0](LICENSE). [TypeScript implementation](apps/agent-extension/src/chat/drafts/post-length.ts) uses Unicode RGI emoji and [domain data](apps/agent-extension/src/chat/drafts/x-tlds.ts). |
| Space and bookmark ordering | [Organization sync](vendor/aux-daemon/stores/organizationSyncMerge.mjs) uses order keys adapted from [fractional-indexing](https://github.com/rocicorp/fractional-indexing) (CC0 1.0), based on David Greenspan’s [Implementing Fractional Indexing](https://observablehq.com/@dgreensp/implementing-fractional-indexing). |
| Speech and search | [Memory search and stemming](apps/memory-helper/THIRD-PARTY-NOTICES.txt), [Speech notices](apps/daemon/src/speech/THIRD-PARTY-NOTICES.txt), [Bekko](scripts/memory-helper/Bekko-LICENSE.txt), [BERT-Mini and the intent router](scripts/launcher-ml/README.md) and [deunicode](apps/memory-helper/Resources/deunicode/LICENSE) |
| Recording | [Codec and source information](scripts/runtime/recording-NOTICE.txt) |

## Binary distribution

This is a source index. Resolve and review the exact components of each built artifact separately. From the repository root, run `pnpm run build`. The daemon writes `apps/daemon/dist/THIRD-PARTY-NOTICES.txt`. The extension writes two review files outside the browser payload.

- `out/extension-notices/THIRD-PARTY-NOTICES.txt` contains license texts from the observed packages and additional credits for the terminal, icons, fonts and source integrations.
- `out/extension-notices/packages.json` maps each observed package version to output files and records SHA-256 hashes of its manifest and notice sections. The top-level hash covers the full notice file.

The extension inventory follows modules and assets reported by Vite. Check static resources, embedded code, fonts and generated data separately, especially after dependency changes. The manual **Browser** workflow retains both sets of notices and the extension inventory for seven days.

The JavaScript lockfiles, runtime recipes and Chromium revision specify additional dependencies. Preserve component terms and required corresponding source alongside any distribution.

The Cursor SDK is not part of this repository. The daemon build fetches it from npm and bundles it under [Anysphere's terms](https://cursor.com/terms-of-service); it runs Cursor's agent for people who sign in with their own Cursor account.

## iOS provider marks

The [iOS drawing table](apps/ios/README.md#provider-artwork) includes LobeHub icons under the [MIT notice](scripts/release/extension-notices/LOBEHUB-LICENSE.txt). The separate monochrome paths in ProviderGlyphSupplement.swift are retained from the iOS application. They identify the corresponding providers and remain subject to their respective owners’ rights.

- The [Cursor](https://cursor.com/brand) shape matches the Cursor path in Simple Icons. The [OpenCode](https://opencode.ai/brand) drawing uses a monochrome frame with a darker panel than the publisher version.
- The Gemini, Groq and Mistral drawings use simplified geometry.
- The exact upstream source for the OpenAI, Claude, xAI, Grok, Google, GitHub Copilot, Vercel, OpenRouter, DeepSeek, Ollama, LM Studio and FX paths remains unverified.

These marks are shown only to identify each provider. They belong to their owners, are not covered by the project license, and grant no trademark rights; see [TRADEMARKS](TRADEMARKS.md).
