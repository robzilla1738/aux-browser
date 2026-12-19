// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DOCK_BADGE_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DOCK_BADGE_H_

#include <map>
#include <utility>

#include "base/no_destructor.h"

namespace aux {
// The Dock tile's badge: how many chats need the user (approval, answer,
// limited or failed), from the `needsYou` every window's feeds carry. Windows
// of the same account report the same number, so each account counts once.
class DockBadge {
 public:
  static DockBadge& Get();
  DockBadge(const DockBadge&) = delete;
  DockBadge& operator=(const DockBadge&) = delete;
  // `reporter` is the window's feed reader, standing for its latest number.
  void Report(const void* reporter, int account, int count);
  void Withdraw(const void* reporter);

 private:
  friend class base::NoDestructor<DockBadge>;
  DockBadge();
  ~DockBadge();
  void Publish();
  std::map<const void*, std::pair<int, int>> reports_;  // reporter → {account, count}
  int shown_ = 0;
};
}  // namespace aux
#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DOCK_BADGE_H_
