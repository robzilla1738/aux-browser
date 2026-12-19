// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_AUX_NTP_PRERENDER_IDLE_POLICY_H_
#define CHROME_BROWSER_AUX_NTP_PRERENDER_IDLE_POLICY_H_

#include "base/functional/callback.h"
#include "base/time/time.h"
#include "base/timer/timer.h"

namespace aux {

// Evict a background Space/profile's warm New Tab prerender after 60 seconds
// without an active eligible browser window for that profile. Active profiles
// keep their warm New Tab intact for instant Cmd+T, and reactivating a profile
// cancels eviction and re-warms immediately via OnBrowserActivated.
inline constexpr base::TimeDelta kNtpPrerenderIdleEvictDelay =
    base::Seconds(60);

class NtpPrerenderIdlePolicy {
 public:
  explicit NtpPrerenderIdlePolicy(base::RepeatingClosure on_evict);
  NtpPrerenderIdlePolicy(const NtpPrerenderIdlePolicy&) = delete;
  NtpPrerenderIdlePolicy& operator=(const NtpPrerenderIdlePolicy&) = delete;
  ~NtpPrerenderIdlePolicy();

  void OnBrowserActivated();
  void OnBrowserDeactivated(bool has_other_active_window,
                            bool has_prerender_or_pending);
  void OnPrerenderScheduled(bool has_active_window);
  void OnResetOrDisabled();
  bool IsEvictScheduled() const;

 private:
  void StartIfNotRunning();

  base::RepeatingClosure on_evict_;
  base::OneShotTimer idle_evict_timer_;
};

}  // namespace aux

#endif  // CHROME_BROWSER_AUX_NTP_PRERENDER_IDLE_POLICY_H_
