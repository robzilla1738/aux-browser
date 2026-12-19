# Provider fixtures

Run `node tools/make-provider-fixtures.mjs` from `apps/ios` to regenerate the files in this directory. These are synthetic responses for the local parser tests. They contain no recorded traffic.

The examples cover fragmented tool arguments, UTF-8 text, partial replies, end markers, model filtering, HTTP errors and a provider error after streaming has begun. The Swift tests define the expected behavior.
