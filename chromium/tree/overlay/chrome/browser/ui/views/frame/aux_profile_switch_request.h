// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PROFILE_SWITCH_REQUEST_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PROFILE_SWITCH_REQUEST_H_

#include <cstdint>
#include <optional>
#include <string>
#include <vector>

#include "base/files/file_path.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "base/timer/timer.h"

class Browser;
class BrowserWindowInterface;
class Profile;

namespace aux {
class ProfilePreviewViews;

// Track chooser and preview state for the current request. This owns
// no UI, creates no preview, and registers no gesture or extension API.
class ProfileSwitchRequest {
 public:
  using Completion = base::OnceCallback<void(Browser*)>;
  ProfileSwitchRequest(BrowserWindowInterface& sender, ProfilePreviewViews& preview);
  ~ProfileSwitchRequest();
  ProfileSwitchRequest(const ProfileSwitchRequest&) = delete;
  ProfileSwitchRequest& operator=(const ProfileSwitchRequest&) = delete;

  // Direct menu selections bypass the preview state
  // or a completion. The actual weak sender is captured before menu teardown.
  static void Dispatch(base::WeakPtr<BrowserWindowInterface> sender,
                       base::FilePath target, Completion completion = {});

  // Completion receives the active window, including any newly
  // activated target. Failure or stale intent returns null.
  void Start(const base::FilePath& target, Completion completion);

  // The genuine live preview must already own borrowed Views. Its existing
  // animation/frame owner calls OnPreviewFrame; no visual is manufactured here.
  void QueuePreviewCommit(base::FilePath target, Completion completion);
  void OnPreviewFrame();
  void CancelPendingPreviewCommit();

 private:
  struct Pending {
    base::FilePath target;
    Completion completion;
    base::WeakPtr<Profile> source;
    std::string source_epoch;
  };
  void CommitSettledPreview(uint64_t generation);
  void Complete(Completion completion, Browser* result);
  static void OnProfileLoaded(
      base::WeakPtr<BrowserWindowInterface> sender,
      base::WeakPtr<Profile> source, uint64_t generation,
      bool allow_cache_continuation, Completion completion, Profile* target);
  static void OnWorkspaceReady(
      base::WeakPtr<BrowserWindowInterface> sender,
      base::WeakPtr<Profile> source, base::WeakPtr<Profile> target,
      uint64_t generation, bool allow_cache_continuation,
      Completion completion, bool ready);
  static void ContinueAfterCacheSetup(
      base::WeakPtr<BrowserWindowInterface> sender,
      base::WeakPtr<Profile> source, base::WeakPtr<Profile> target,
      uint64_t generation, Completion completion);

  base::WeakPtr<BrowserWindowInterface> sender_;
  base::raw_ref<ProfilePreviewViews> preview_;
  std::optional<Pending> pending_;
  uint64_t generation_ = 0;
  bool loading_ = false;
  base::OneShotTimer settle_timer_;
  base::WeakPtrFactory<ProfileSwitchRequest> weak_factory_{this};
};
}  // namespace aux
#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PROFILE_SWITCH_REQUEST_H_
