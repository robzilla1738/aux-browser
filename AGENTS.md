# Aux development

Read [README.md](README.md) and [CONTRIBUTING.md](CONTRIBUTING.md). Preserve existing public APIs and data formats unless a change includes a migration plan. Keep product data, local signing identities and unpublished materials out of source and logs. Use only disposable fixtures for automated tests.

Run `pnpm test` after changes to JavaScript or TypeScript. Run the Swift package tests for iOS changes and the offline Chromium checks for native changes. Include the platform, toolchain, commands and skipped checks in your review.

Report what actually ran. Leave releases, signing and external publication to the maintainers.
