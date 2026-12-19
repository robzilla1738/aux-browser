// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#ifndef CHROME_BROWSER_AUX_AUX_STARTUP_PROGRESS_DEADLINE_H_
#define CHROME_BROWSER_AUX_AUX_STARTUP_PROGRESS_DEADLINE_H_

#include <cstdint>
#include <ctime>
#include <string>
#include <string_view>

#include "base/time/time.h"

namespace aux::peer {

// How long the browser waits for its daemon child to publish a home. A stuck
// daemon is refused once it makes no progress for `idle`; a slow one (a busy
// Mac) keeps going while it does, up to `cap` in all. Progress is a count that
// only rises, such as the daemon's authenticated exchanges.
class StartupProgressDeadline {
 public:
  static constexpr base::TimeDelta kIdle = base::Seconds(90);
  static constexpr base::TimeDelta kCap = base::Minutes(10);

  explicit StartupProgressDeadline(base::TimeTicks start,
                                   base::TimeDelta idle = kIdle,
                                   base::TimeDelta cap = kCap);
  // Records progress when `count` is higher than any count seen so far.
  void Observe(uint64_t count, base::TimeTicks now);
  // The latest time startup may still run: the idle limit after the last
  // progress, never past the cap.
  base::TimeTicks Deadline() const;
  bool Expired(base::TimeTicks now) const { return now >= Deadline(); }
  uint64_t count() const { return count_; }
  base::TimeDelta Elapsed(base::TimeTicks now) const { return now - start_; }
  base::TimeDelta SinceProgress(base::TimeTicks now) const { return now - progress_; }

 private:
  base::TimeTicks start_, progress_;
  base::TimeDelta idle_, cap_;
  uint64_t count_ = 0;
};

// One startup-refusal.log line. `stage` is a static source literal.
std::string StartupRefusalLine(time_t now,
                               std::string_view stage,
                               int pid,
                               int64_t elapsed_ms,
                               int64_t since_progress_ms,
                               uint64_t progress);

}  // namespace aux::peer

#endif  // CHROME_BROWSER_AUX_AUX_STARTUP_PROGRESS_DEADLINE_H_
