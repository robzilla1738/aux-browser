// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DEVELOPER_BAR_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DEVELOPER_BAR_H_

#include <memory>
#include <string>
#include <vector>

#include "base/callback_list.h"
#include "base/memory/raw_ptr.h"
#include "components/prefs/pref_change_registrar.h"
#include "content/public/browser/web_contents_observer.h"
#include "ui/menus/simple_menu_model.h"
#include "ui/views/view.h"

class ContentsWebView;
class PrefService;
namespace views {
class ImageButton;
class LabelButton;
}  // namespace views

namespace aux {
class ActionMenu;

void RunDeveloperAction(content::WebContents& page, int command);
std::unique_ptr<views::View> CreateDeveloperSiteRow(content::WebContents& page);

// A horizontal omnibox hosts just the controls. In sidebar navigation or a
// split, each content container hosts the same tools with its own address.
// Never resolve a tool's target by querying the window's active tab.
class DeveloperBar final : public views::View,
                           public content::WebContentsObserver,
                           public ui::SimpleMenuModel::Delegate {
  METADATA_HEADER(DeveloperBar, views::View)

 public:
  static constexpr int kHeight = 32;
  explicit DeveloperBar(ContentsWebView* pane = nullptr);
  ~DeveloperBar() override;

  // Returns whether to show the complete URL in the resting omnibox.
  bool UpdateOmnibox(content::WebContents* page, int available_width);
  bool ShowInPane() const;
  std::u16string FullAddress() const;

 private:
  void BindPage(content::WebContents* page);
  void Refresh();
  void BuildControls();
  void UpdateInk();
  void OnThemeChanged() override;
  void FocusAddress();
  void OpenMenu(const ui::Event& event);
  void Invoke(int command);
  PrefService* Prefs() const;

  void Layout(PassKey) override;
  void DidFinishNavigation(content::NavigationHandle* navigation) override;
  void DidToggleFullscreenModeForTab(bool entered, bool resize) override;
  void WebContentsDestroyed() override;
  bool IsCommandIdChecked(int command) const override;
  void ExecuteCommand(int command, int flags) override;

  const bool pane_;
  bool tools_enabled_ = false;
  base::CallbackListSubscription attached_;
  base::CallbackListSubscription detached_;
  PrefChangeRegistrar preferences_;
  std::vector<int> pinned_;
  std::vector<raw_ptr<views::ImageButton>> actions_;
  raw_ptr<views::ImageButton> more_ = nullptr;
  raw_ptr<views::LabelButton> address_ = nullptr;
  ui::SimpleMenuModel first_{this};
  ui::SimpleMenuModel customize_{this};
  ui::SimpleMenuModel menu_{this};
  std::unique_ptr<ActionMenu> runner_;
};

}  // namespace aux
#endif
