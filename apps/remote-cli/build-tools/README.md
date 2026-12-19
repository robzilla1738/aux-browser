# Build the portable CLI on Linux

Build on a native x86-64 or arm64 Linux machine with a POSIX shell, curl, GNU tar, gzip, xz, coreutils and a standard glibc userspace. The build downloads the pinned Node.js Linux archive and npm build dependencies. The browser and daemon packages need no installation.

From the repository root, choose the command for your machine.

```sh
apps/remote-cli/build-sea.sh x64
apps/remote-cli/build-sea.sh arm64
```

The script checks the actual CPU and archive checksum. The Node.js 24.22.2 executable generates its own single-executable application blob. The pinned tool lock installs esbuild and postject without package lifecycle scripts. The build validates public verification roots using the same modules as the CLI. No account or signing keys are required.

## Inspect a candidate

The output directory is `out/remote-cli/<version>/`. It contains an unsigned tarball per architecture and a corresponding SHA-256 checksum. Use a fresh output directory for a new build of the same version. To inspect an x64 candidate, change into its output directory and run the following in a fresh workspace.

```sh
sha256sum -c ./*linux-x64-unsigned.tar.gz.sha256
mkdir candidate
tar -xzf ./*linux-x64-unsigned.tar.gz -C candidate
cd candidate
sha256sum -c SHA256SUMS
./aux-linux-x64 --version
```

The archive contains the native executable, portable `aux.mjs`, `install.sh`, checksums, project notices, the Node.js distribution license, a CycloneDX inventory and an unsigned build record. The build record lists input paths and hashes, the verified Node.js archive, material outputs and the CI revision and run when available. The inventory distinguishes the embedded runtime from npm tools used to build it.

## CI and releases

Pushes and pull requests use native runners for both architectures. Each build checks the executable, a missing-input error and both installer paths using file URLs and empty temporary homes. The workflow unpacks the final archive and rechecks its contents.

To prepare unsigned candidates, dispatch **Portable CLI** with the exact version exported by `aux.mjs`. CI retains the two architecture archives for seven days. Compare both portable module digests, verify the revision, and review the inventory and notices before handing candidate bytes to the separate signing process. The archive and its adjacent hashes are unsigned. The workflow never signs, publishes or changes the update channel.

When updating Node.js, obtain both Linux archive SHA-256 values from the publisher's verified release checksums and update them together with the runtime version. Keep source checks on Node 26 separate from the runtime used to generate and inject the SEA blob.
