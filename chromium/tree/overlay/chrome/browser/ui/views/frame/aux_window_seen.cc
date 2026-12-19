// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_window_seen.h"

#include <utility>

#include "base/functional/bind.h"
#include "base/task/single_thread_task_runner.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/visibility.h"
#include "content/public/browser/web_contents.h"

namespace aux {
AuxWindowSeen::AuxWindowSeen(BrowserWindowInterface& browser,
                             base::RepeatingClosure changed)
    : browser_(browser.GetWeakPtr()), changed_(std::move(changed)) {
  active_tab_changed_ = browser.RegisterActiveTabDidChange(base::BindRepeating(
      [](AuxWindowSeen* seen, BrowserWindowInterface*) {
        seen->WatchActivePage();
        seen->changed_.Run();
      },
      base::Unretained(this)));
  WatchActivePage();
}

AuxWindowSeen::~AuxWindowSeen() = default;

bool AuxWindowSeen::seen() const {
  return web_contents() &&
         web_contents()->GetVisibility() == content::Visibility::VISIBLE;
}

void AuxWindowSeen::WatchActivePage() {
  auto* tab = browser_ ? browser_->GetActiveTabInterface() : nullptr;
  Observe(tab ? tab->GetContents() : nullptr);
}

void AuxWindowSeen::OnVisibilityChanged(content::Visibility) {
  changed_.Run();
}

void AuxWindowSeen::WebContentsDestroyed() {
  // The active tab's page can be replaced where it stands (a discard) with no
  // change of active tab: watch whatever is there once the swap is done.
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(
                     [](base::WeakPtr<AuxWindowSeen> seen) {
                       if (!seen) return;
                       seen->WatchActivePage();
                       seen->changed_.Run();
                     },
                     weak_.GetWeakPtr()));
}
}  // namespace aux
