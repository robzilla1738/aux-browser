// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_RENDERER_HOST_AUX_PULL_TO_REFRESH_MAC_H_
#define CHROME_BROWSER_RENDERER_HOST_AUX_PULL_TO_REFRESH_MAC_H_

#import <AppKit/AppKit.h>

#include "base/functional/callback.h"
#include "base/memory/weak_ptr.h"
#include "chrome/browser/renderer_host/aux_pull_tracker.h"

namespace content {
class WebContents;
}

namespace aux {

// Pull a page down from its top to refresh it, as in Safari. One for each page
// view, so in a split or in Peek only the page under the fingers is pulled.
class PullToRefresh {
 public:
  explicit PullToRefresh(
      base::RepeatingCallback<content::WebContents*()> contents);
  PullToRefresh(const PullToRefresh&) = delete;
  PullToRefresh& operator=(const PullToRefresh&) = delete;
  ~PullToRefresh();

  // Only watches: the page still gets the event, and its rubber band moves.
  void OnScrollWheel(NSEvent* event);
  void OnGestureAck(const blink::WebGestureEvent& event, bool consumed);
  void OnOverscroll(const ui::DidOverscrollParams& params);
  void Cancel();

 private:
  // Shows what the tracker made of the last event.
  void Update();
  void End(bool lifted);
  void StopWatching();

  const base::RepeatingCallback<content::WebContents*()> contents_;
  PullTracker tracker_;
  bool shown_ = false;
  bool armed_ = false;
  // Sees the fingers lift wherever the pointer is by then.
  id __strong lift_monitor_ = nil;
  base::WeakPtrFactory<PullToRefresh> weak_{this};
};

}  // namespace aux

#endif  // CHROME_BROWSER_RENDERER_HOST_AUX_PULL_TO_REFRESH_MAC_H_
