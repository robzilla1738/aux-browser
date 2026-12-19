// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#include "chrome/browser/aux/aux_startup_progress_deadline.h"

#include <algorithm>

#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"

namespace aux::peer {

StartupProgressDeadline::StartupProgressDeadline(base::TimeTicks start,
                                                 base::TimeDelta idle,
                                                 base::TimeDelta cap)
    : start_(start), progress_(start), idle_(idle), cap_(cap) {}

void StartupProgressDeadline::Observe(uint64_t count, base::TimeTicks now) {
  if (count <= count_) return;
  count_ = count;
  progress_ = now;
}

base::TimeTicks StartupProgressDeadline::Deadline() const {
  return std::min(progress_ + idle_, start_ + cap_);
}

std::string StartupRefusalLine(time_t now,
                               std::string_view stage,
                               int pid,
                               int64_t elapsed_ms,
                               int64_t since_progress_ms,
                               uint64_t progress) {
  return base::StrCat({base::NumberToString(static_cast<int64_t>(now)),
                       " Aux browser startup refused: stage=", stage,
                       " pid=", base::NumberToString(pid),
                       " elapsed-ms=", base::NumberToString(elapsed_ms),
                       " since-progress-ms=", base::NumberToString(since_progress_ms),
                       " progress=", base::NumberToString(progress), "\n"});
}

}  // namespace aux::peer
