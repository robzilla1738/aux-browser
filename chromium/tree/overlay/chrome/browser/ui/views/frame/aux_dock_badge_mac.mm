// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_dock_badge.h"

#import <AppKit/AppKit.h>

#include <algorithm>

#include "base/i18n/number_formatting.h"
#include "base/no_destructor.h"
#include "base/strings/sys_string_conversions.h"

namespace aux {
DockBadge::DockBadge() = default;
DockBadge::~DockBadge() = default;
DockBadge& DockBadge::Get() {
  static base::NoDestructor<DockBadge> badge;
  return *badge;
}
void DockBadge::Report(const void* reporter, int account, int count) {
  reports_[reporter] = {account, count};
  Publish();
}
void DockBadge::Withdraw(const void* reporter) {
  if (reports_.erase(reporter)) Publish();
}
void DockBadge::Publish() {
  std::map<int, int> accounts;
  for (const auto& [reporter, report] : reports_) {
    int& count = accounts[report.first];
    count = std::max(count, report.second);
  }
  int total = 0;
  for (const auto& [account, count] : accounts) total += count;
  if (total == shown_) return;
  shown_ = total;
  // Empty clears the badge.
  NSApp.dockTile.badgeLabel =
      total ? base::SysUTF16ToNSString(base::FormatNumber(total)) : @"";
}
}  // namespace aux
