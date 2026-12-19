#pragma once
#include "AuxOwnedNativePeerChild.h"
#include "chrome/browser/aux/feature_store/feature_write_participant.h"
#include "base/files/file_path.h"
#include "base/functional/callback.h"
#include "base/time/time.h"
#include "base/command_line.h"
#include <chrono>
#include <memory>
#include <optional>
#include <array>
#include <string>
#include <string_view>

namespace aux::peer {
// Factual native lifecycle observation. Even the final phase is not a whole-
// browser drain certificate and cannot authorize recovery or release a lease.
struct BrowserShutdownObservation {
  bool wrong_process = false;
  bool admission_closed = false;
  bool sequence_uncertain = false;
  uint32_t phase = 0;
  uint64_t admitted_generation = 0;
  uint64_t active_authority_reads = 0;
  bool monitor_running = false;
  bool whole_writer_drain_proven = false;
  aux::features::NativeFeatureWriteObservation feature_writes;
};
void BeginNativeBrowserShutdown();
void ObserveNativeBrowserProfileTeardown();
void ObserveNativeBrowserThreadsDestroyed();
void ObserveNativeBrowserProcessDestroyed();
void ObserveNativeBrowserPostShutdownIO();
void ObserveNativeBrowserPartsDestroyed();
BrowserShutdownObservation InspectNativeBrowserShutdown();
// Fresh-only native retained grant; old policy, existing roots and unknown refuse.
bool AuthorizeNativeBrowserStartupBeforeLocalState();
// Builds OS path-based write restrictions from the currently admitted native
// Owner roots only. Host command arguments never choose the protected roots.
std::optional<base::CommandLine> PrepareNativeHostPathWriteRestrictions(
    const base::CommandLine& host);
enum class SelectedStateHomeRoute { unselected, current, unavailable, closed, wrongProcess };
struct SelectedStateHomeResolution {
  SelectedStateHomeRoute route;
  base::FilePath path;
  uint64_t ready_exports = 0;
  int child_pid = -1;
  // Which daemon this is. The peer's wire generation starts at 1 for every
  // daemon, so a replacement is told apart by this count, which only grows.
  uint64_t epoch = 0;
};
struct SelectedStateHomeObservation {
  SelectedStateHomeRoute route;
  bool monitor_running = false;
  uint64_t active_reads = 0;
  bool initialization_pending = false;
  bool monitor_join_pending = false;
  std::optional<NativeChildObservation> child_close = std::nullopt;
};
struct NativeDaemonSignatureReply {
  DaemonAuthorityStatus status = DaemonAuthorityStatus::refused;
  std::optional<std::string> signature;
};
// Native-only capture data route, never migration/profile authority.
DaemonAuthorityReply ExchangeNativeSelectedHostFrame(std::span<const uint8_t> frame);
DaemonAuthorityReply ExchangeNativeSelectedUiCaptureFrame(std::span<const uint8_t> frame);
NativeDaemonSignatureReply ObserveNativeSelectedDaemonChallenge(std::string_view encoded_message, bool observe_only = false);
std::optional<std::string> SignNativeSelectedDaemonChallenge(std::string_view encoded_message);
std::optional<std::string> GetNativeSelectedInstallationPublicKeys();
std::optional<std::array<uint8_t, 32>> GetNativeSelectedAgentInboxV2MasterKey();
// Native-only, one-shot selected route. No path/env/status/JSON setter exists.
// It retains actual selected child ownership; it does not admit profile writers.
bool InstallNativeSelectedStateHome(std::unique_ptr<SelectedNativeHome> selected);
SelectedStateHomeResolution ReadNativeSelectedStateHome();
// Cheap: the epoch of the selected daemon while it is still live, else 0. No
// signature or directory check; ReadNativeSelectedStateHome() does those.
uint64_t NativeSelectedStateHomeEpoch();
// The daemon exited while the browser stayed open, so one replacement may run.
bool NativeSelectedChildLost();
// Cheap, outside shutdown: the pid of the selected daemon's process while it
// runs unreaped without a peer, else 0. Without a peer means its peer is gone,
// or its ready pulse has stopped: the executable's native thread sends one
// every 3 s while its JS side runs, and when the JS side ends it stops the
// pulse but keeps its port, so the peer itself is never seen lost. Such a
// process waits for a browser teardown that never comes, so only ending it
// lets the lost-child relaunch replace it.
int NativeSelectedLiveChildWithoutPeer();
// The decision above, from one reading of the selected home. No pulse yet is a
// daemon still starting, and a process stopped by a signal (SIGSTOP, a
// debugger) is slow, not without its peer: this names neither.
bool LiveChildWithoutPeer(bool peer_lost,
                          const std::optional<ReadyHomePulse>& pulse,
                          const NativeChildObservation& child,
                          bool stopped,
                          std::chrono::steady_clock::time_point now);
// Installs a replacement into the running monitor; the browser must admit it again.
bool ReplaceNativeSelectedStateHome(std::unique_ptr<SelectedNativeHome> selected);
// A replacement that failed admission: the peer closes and the daemon exits.
void DiscardReplacementNativeSelectedStateHome();
// Quit has begun: no replacement may install from here on.
void RefuseNativeDaemonRelaunch();
// Native-only read/reap observation of the original selected child. This does
// not close its parent peer, roots or admission and cannot certify no-child.
SelectedStateHomeObservation InspectNativeSelectedOwnedChildForShutdown();
// Shutdown without a daemon session token: the original child drains on
// SIGTERM, with this browser's peer still serving it. False when there is no
// unreaped original child to ask.
bool TerminateNativeSelectedOwnedChildForShutdown();
// Outside shutdown: ends a selected child that is alive but never became
// ready, so its monitor reaps it and the lost-child relaunch replaces it.
// SIGTERM, or SIGKILL when `force`. False when there is no such child.
bool EndUnresponsiveNativeSelectedOwnedChild(bool force);
SelectedStateHomeObservation CloseNativeSelectedStateHome();
// Blocks the caller, up to `timeout`, until the selected daemon's original
// child has exited and been reaped by its sole reaper, its monitor has left
// and no read holds its owner; true once that holds. Wakes on each change
// rather than polling. It closes nothing: the caller's
// CloseNativeSelectedStateHome() still confirms and joins (NC-15).
bool WaitForNativeChildReaped(base::TimeDelta timeout);
// Blocks the caller, up to `timeout`, until the selected home's state next
// changes (a reap, the monitor leaving, a read ending, initialization ending).
// For a close that found something still open once the child was reaped.
void WaitForNativeHomeChange(base::TimeDelta timeout);
// Registers or clears the UI-sequence wakeup hint fired when the authenticated
// daemon signals that its HTTP server is listening and ready.
void SetNativeDaemonHttpReadyObserver(base::RepeatingClosure callback);
}  // namespace aux::peer
