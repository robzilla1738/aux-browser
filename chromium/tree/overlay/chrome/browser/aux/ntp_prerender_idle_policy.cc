// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/aux/ntp_prerender_idle_policy.h"

#include <utility>

#include "base/location.h"

namespace aux {

NtpPrerenderIdlePolicy::NtpPrerenderIdlePolicy(base::RepeatingClosure on_evict)
    : on_evict_(std::move(on_evict)) {}

NtpPrerenderIdlePolicy::~NtpPrerenderIdlePolicy() = default;

void NtpPrerenderIdlePolicy::OnBrowserActivated() {
  idle_evict_timer_.Stop();
}

void NtpPrerenderIdlePolicy::OnBrowserDeactivated(
    bool has_other_active_window,
    bool has_prerender_or_pending) {
  if (has_other_active_window || !has_prerender_or_pending) {
    return;
  }
  StartIfNotRunning();
}

void NtpPrerenderIdlePolicy::OnPrerenderScheduled(bool has_active_window) {
  if (has_active_window) {
    idle_evict_timer_.Stop();
    return;
  }
  StartIfNotRunning();
}

void NtpPrerenderIdlePolicy::OnResetOrDisabled() {
  idle_evict_timer_.Stop();
}

bool NtpPrerenderIdlePolicy::IsEvictScheduled() const {
  return idle_evict_timer_.IsRunning();
}

void NtpPrerenderIdlePolicy::StartIfNotRunning() {
  if (!idle_evict_timer_.IsRunning()) {
    idle_evict_timer_.Start(FROM_HERE, kNtpPrerenderIdleEvictDelay, on_evict_);
  }
}

}  // namespace aux
