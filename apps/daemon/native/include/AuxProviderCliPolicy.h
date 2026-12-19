// Provider launch contract for native hosts. Only these strings are shared.
// The launcher supplies its own process and permission checks. Check parity
// with node --test test/provider-cli/provider-cli.test.mjs from apps/daemon.
#ifndef AUX_PROVIDER_CLI_POLICY_H
#define AUX_PROVIDER_CLI_POLICY_H

static const char kAuxProviderWatchdog[] = "trap : TERM INT HUP; (read _ <&3; kill -KILL 0) & watch=$!; \"$@\" 3<&-; code=$?; kill \"$watch\" 2>/dev/null; exit \"$code\"";
static const char kAuxProviderName[] = "aux-cli";
static const char kAuxProviderUnconfinedName[] = "aux-cli-unconfined";

#endif
