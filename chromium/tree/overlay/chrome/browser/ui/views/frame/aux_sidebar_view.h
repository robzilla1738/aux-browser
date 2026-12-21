// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SIDEBAR_VIEW_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SIDEBAR_VIEW_H_

#include <cstdint>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <vector>

#include "base/files/file_path.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "base/task/cancelable_task_tracker.h"
#include "base/time/time.h"
#include "base/values.h"
#include "base/timer/timer.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/tabs/tab_strip_model_observer.h"
#include "chrome/browser/ui/views/frame/aux_native_task_feed.h"
#include "components/bookmarks/browser/base_bookmark_model_observer.h"
#include "components/bookmarks/browser/bookmark_model.h"
#include "components/prefs/pref_change_registrar.h"
#include "ui/menus/simple_menu_model.h"
#include "ui/views/context_menu_controller.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/menu/menu_runner.h"
#include "ui/views/view.h"

class BrowserWindowInterface;
class Profile;
class TabDragTarget;
namespace content {
class WebContents;
}  // namespace content

// Present Library actions outside the narrow embedded notes document.
void ShowAuxNoteMenu(content::WebContents& sender, const base::DictValue& request,
                     base::OnceCallback<void(int)> selected);

// The primary profile menu requires an anchor in a live Widget.
// The sidebar's footer opens it above its button. `below` is for the button at
// the tab strip's end: under it, trailing edges aligned, submenus on the
// leading side, so all of it stays inside the window.
void ShowAuxProfileMenu(BrowserWindowInterface* browser, views::View* anchor,
                        bool below = false);
bool IsAuxProfileMenuShowing(BrowserWindowInterface* browser);
// Window-scoped synchronization only. Folders own the visible grouping.
std::unique_ptr<views::View> CreateAuxSplitObserver(BrowserWindowInterface& browser);
bool ShowAuxNewSubmenu(content::WebContents* sender,
                       BrowserWindowInterface& browser, int active,
                       std::string_view section, int top, int rows,
                       base::OnceClosure closed);
base::ListValue AuxNewMenuItems(BrowserWindowInterface& browser);
bool RunAuxNewMenuItem(BrowserWindowInterface& browser, std::string_view key);

// Opens above the sidebar footer or below the trailing toolbar button.
base::WeakPtr<views::Widget> ShowAuxNewMenu(BrowserWindowInterface* browser,
                                            views::View* anchor,
                                            bool below = false);
// The top row's Space button's list: every Space to switch to, and New Space.
// `closed` runs as the list closes.
base::WeakPtr<views::Widget> ShowAuxSpaceSwitcher(BrowserWindowInterface* browser,
                                                  views::View* anchor,
                                                  base::OnceClosure closed);
// A bookmark folder of the Space, listed under its chip in the strip across
// the top: its pages to open, and a row that bookmarks the tab in front into
// it. `closed` runs as the list closes.
base::WeakPtr<views::Widget> ShowAuxFolderMenu(BrowserWindowInterface* browser,
                                               views::View* anchor,
                                               int64_t folder,
                                               base::OnceClosure closed);
base::WeakPtr<views::Widget> ShowAuxSpaceSwitcherSubmenu(
    BrowserWindowInterface* browser, views::View* anchor,
    base::OnceClosure closed, bool leftward = false);
// Actual kind7 menu for this registered profile and clicked live anchor.
void ShowAuxProfileActions(BrowserWindowInterface* browser,
                           views::View* anchor,
                           const base::FilePath& path);

namespace network {
class SimpleURLLoader;
}

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SIDEBAR_VIEW_H_
