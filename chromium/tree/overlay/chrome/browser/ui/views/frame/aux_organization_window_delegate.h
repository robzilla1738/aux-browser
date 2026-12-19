// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_ORGANIZATION_WINDOW_DELEGATE_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_ORGANIZATION_WINDOW_DELEGATE_H_
#include <string>
#include "base/callback_list.h"
#include "base/functional/callback.h"
namespace aux {
// Implemented by the actual browser-window owner. Spaces and selected views
// remain window-local; the profile organization service owns logical records.
class OrganizationWindowDelegate {
 public:
  virtual ~OrganizationWindowDelegate() = default;
  virtual bool IsProjectionReady() const = 0;
  virtual bool ShouldDisplayLogicalEntry(const std::string&) const = 0;
  virtual std::string ActiveSpaceId() const = 0;
  virtual std::string SelectedLogicalTabId() const = 0;
  virtual bool SelectSpace(const std::string& id) = 0;
  virtual void OpenLogicalTab(const std::string& id,
                              base::OnceCallback<void(bool)> reply) = 0;
  // This is an unload request, never authority to discard protected work.
  virtual void UnloadLogicalTab(const std::string& id,
                                base::OnceCallback<void(bool)> reply) = 0;
  virtual void ArchiveLogicalEntry(const std::string& id,
                                   base::OnceCallback<void(bool)> reply) = 0;
  virtual void SplitLogicalTabs(const std::string& source, const std::string& target,
                                bool stacked, bool leading, base::OnceCallback<void(bool)> reply) = 0;
  virtual base::CallbackListSubscription ObserveWindowState(
      base::RepeatingClosure callback) = 0;
  using SelectionCallback =
      base::RepeatingCallback<void(bool active_changed, bool selection_changed)>;
  virtual base::CallbackListSubscription ObserveSelectionChanged(
      SelectionCallback callback) = 0;
  // The live page of one logical tab changed its title or stopped loading:
  // only the rows showing that tab change, not the window's lists.
  using PageCallback = base::RepeatingCallback<void(const std::string& logical_id)>;
  virtual base::CallbackListSubscription ObservePageChanged(PageCallback callback) = 0;
  // A note for the window's status line; `undoable` offers Undo beside it.
  // `undo_token` is the change the note can take back, empty when it can't.
  using StatusCallback = base::RepeatingCallback<void(const std::u16string&, const std::string& undo_token)>;
  virtual base::CallbackListSubscription ObserveStatus(StatusCallback callback) = 0;
};
}  // namespace aux
#endif
