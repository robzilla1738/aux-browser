#pragma once
#include "AuxSelectedStateHome.h"
#include <optional>
#include "base/files/file_path.h"
#include "base/time/time.h"

namespace aux::peer {
// Native startup only, before profile/extension construction. The fixed signed
// bundle derives its own child image; no caller path, identity or home exists.
// This starts only the fresh native service, not a legacy-state migration.
SelectedStateHomeResolution StartSealedNativeDaemonBeforeProfiles();
// Spawns the sealed daemon in BasicStartupComplete and overlaps its readiness
// with early Chromium initialization on both fresh and warm launches.
bool SpawnSealedNativeDaemonEarly();
// On a fresh home (no ordinary lease yet), joins the background daemon startup
// and verifies the browser startup lease before Chromium writes anything under
// User Data (starting with InitMacCrashReporter). No-op on warm homes.
bool AwaitSealedNativeDaemonBeforeFreshStateWrites();
// Joins the background daemon startup (if overlapped) and verifies both the
// selected home and browser startup lease strictly before Local State IO.
bool AwaitSealedNativeDaemonBeforeLocalState();
// Records which step StartSealedNativeDaemonBeforeProfiles() stopped at.
void ReportPairedDaemonRefusal();
// One startup-refusal.log line for a refused user-data selection. A stray
// entry in ~/Library/Application Support/Aux is passed over, never the cause.
void ReportUserDirectoryRefusal();
// Blocking. Launches a replacement for a daemon that exited under this browser
// and admits it; the sealed checks are the same ones startup passed.
SelectedStateHomeResolution RelaunchSealedNativeDaemon();
// The sealed bundle's strict pass. Local State waits for it on a bundle that
// has not passed before; on one that has, it starts once startup is done.
// Either way a failed pass ends the process.
void AwaitSealedStrictPass();
void StartDeferredSealedStrictPass();
// Observation of the existing one-shot startup budget, never a new allowance.
base::TimeTicks NativeBrowserStartupDeadline();
// Native signed-image observations and fixed OS-user directories only. These
// never select legacy state, settle a writer, or authorize browser startup.
struct NativeUserStartupPaths {
  base::FilePath home;
  base::FilePath data;
  base::FilePath cache;
};
int InspectSealedNativeDaemonLaunchLocationMode();
std::optional<NativeUserStartupPaths> DeriveOrdinaryUserStartupPaths();
bool PrepareOrdinaryUserStartupPaths(const NativeUserStartupPaths&);
bool RevalidateOrdinaryUserStartupPaths(const NativeUserStartupPaths&);
}
