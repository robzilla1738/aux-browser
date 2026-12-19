// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_TASK_REVIEW_BUBBLE_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_TASK_REVIEW_BUBBLE_H_

#include "base/memory/weak_ptr.h"
#include "chrome/browser/ui/views/frame/aux_native_task_feed.h"
#include "ui/views/bubble/bubble_dialog_delegate_view.h"

namespace views {
class Label;
class MdTextButton;
}

// Native row-anchored review. The caller binds the profile-scoped feed; each
// decision retains the task and pending-action identities that were displayed.
class AuxTaskReviewBubble : public views::BubbleDialogDelegate {
 public:
  using ResolveCallback = base::RepeatingCallback<void(
      const std::string&, const std::string&, base::DictValue,
      AuxNativeTaskFeed::ActionCallback)>;
  static views::Widget* Show(views::View* anchor,
                            AuxNativeTask task,
                            ResolveCallback resolve,
                            base::OnceClosure open_conversation,
                            base::OnceClosure on_closed);
  ~AuxTaskReviewBubble() override;
 private:
  AuxTaskReviewBubble(views::View* anchor,
                      AuxNativeTask task,
                      ResolveCallback resolve,
                      base::OnceClosure open_conversation,
                      base::OnceClosure on_closed);
  void Decide(bool allow);
  void OnResolved(std::optional<std::u16string> error);
  void OpenConversation();

  const AuxNativeTask task_;
  ResolveCallback resolve_;
  base::OnceClosure open_conversation_;
  raw_ptr<views::Label> error_label_ = nullptr;
  raw_ptr<views::MdTextButton> allow_ = nullptr;
  raw_ptr<views::MdTextButton> deny_ = nullptr;
  base::WeakPtrFactory<AuxTaskReviewBubble> weak_factory_{this};
};
#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_TASK_REVIEW_BUBBLE_H_
