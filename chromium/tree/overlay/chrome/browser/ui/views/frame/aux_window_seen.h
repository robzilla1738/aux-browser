// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_WINDOW_SEEN_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_WINDOW_SEEN_H_

#include "base/callback_list.h"
#include "base/functional/callback.h"
#include "base/memory/weak_ptr.h"
#include "content/public/browser/web_contents_observer.h"

class BrowserWindowInterface;

namespace aux {
// Whether anyone can see a browser window, for animations that wait while
// nobody can: its active page is hidden when the window is minimised or put
// away, and occluded when covered. Views on macOS hear of neither.
class AuxWindowSeen final : public content::WebContentsObserver {
 public:
  // `changed` runs when the answer may have changed.
  AuxWindowSeen(BrowserWindowInterface& browser, base::RepeatingClosure changed);
  ~AuxWindowSeen() override;
  bool seen() const;

 private:
  void WatchActivePage();
  // content::WebContentsObserver:
  void OnVisibilityChanged(content::Visibility visibility) override;
  void WebContentsDestroyed() override;

  base::WeakPtr<BrowserWindowInterface> browser_;
  base::RepeatingClosure changed_;
  base::CallbackListSubscription active_tab_changed_;
  base::WeakPtrFactory<AuxWindowSeen> weak_{this};
};
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_WINDOW_SEEN_H_
