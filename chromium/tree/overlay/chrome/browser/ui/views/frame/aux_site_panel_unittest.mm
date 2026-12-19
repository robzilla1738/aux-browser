// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#import <AppKit/AppKit.h>

#include <memory>
#include <string>

#include "base/functional/callback.h"
#include "base/functional/callback_helpers.h"
#include "base/test/bind.h"
#include "chrome/browser/aux/agent_extension_pages.h"
#include "chrome/browser/notifications/notification_common.h"
#include "chrome/browser/ui/toolbar/toolbar_action_view_model.h"
#include "chrome/browser/ui/views/frame/aux_site_panel.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "ui/base/ime/text_input_flags.h"
#include "ui/base/ime/text_input_type.h"
#include "ui/base/models/image_model.h"
#include "ui/base/mojom/menu_source_type.mojom.h"
#include "ui/gfx/geometry/point.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/menus/simple_menu_model.h"
#include "ui/views/controls/menu/menu_runner.h"
#include "ui/views/test/views_test_base.h"
#include "ui/views/widget/widget.h"
#include "url/gurl.h"

@protocol AuxRenderWidgetHostViewCocoaTestProxy
- (instancetype)initWithHost:(void*)host withHostHelper:(void*)hostHelper;
- (void)setHostDisconnected;
- (void)setTextInputType:(ui::TextInputType)textInputType;
- (void)setTextInputFlags:(int)textInputFlags;
- (NSTextCheckingType)allowedTextCheckingTypes;
- (BOOL)validateUserInterfaceItem:(id<NSValidatedUserInterfaceItem>)item;
@end

namespace aux {
namespace {

// Simulates ExtensionActionViewModel::GetContextMenu(): every call destroys and
// replaces `context_menu_model_`, matching production behavior that triggered
// the Site Panel UAF crash.
class FakeExtensionActionViewModel final
    : public ToolbarActionViewModel,
      public ui::SimpleMenuModel::Delegate {
 public:
  explicit FakeExtensionActionViewModel(std::string id) : id_(std::move(id)) {}
  ~FakeExtensionActionViewModel() override = default;

  void SetOnTogglePin(base::RepeatingClosure on_toggle_pin) {
    on_toggle_pin_ = std::move(on_toggle_pin);
  }

  int get_context_menu_calls() const { return get_context_menu_calls_; }
  int menu_executions() const { return menu_executions_; }
  bool execute_survived_alive() const { return execute_survived_alive_; }
  ui::SimpleMenuModel* current_menu() const { return menu_.get(); }

  // ToolbarActionViewModel:
  std::string GetId() const override { return id_; }
  base::CallbackListSubscription RegisterIconUpdateObserver(
      base::RepeatingClosure observer) override {
    return {};
  }
  ui::ImageModel GetIcon(content::WebContents*, const gfx::Size&) override {
    return {};
  }
  std::u16string GetActionName() const override { return u"Test Extension"; }
  std::u16string GetActionTitle(content::WebContents*) const override {
    return u"Test Extension";
  }
  std::u16string GetAccessibleName(content::WebContents*) const override {
    return u"Test Extension";
  }
  std::u16string GetTooltip(content::WebContents*) const override {
    return u"Test Extension";
  }
  HoverCardState GetHoverCardState(content::WebContents*) const override {
    return {};
  }
  HoverCardUiState GetHoverCardUiState(const HoverCardState&,
                                       content::WebContents*) const override {
    return {};
  }
  bool IsEnabled(content::WebContents*) const override { return true; }
  bool IsShowingPopup() const override { return false; }
  void HidePopup() override {}
  gfx::NativeView GetPopupNativeViewForTesting() override { return {}; }
  ui::MenuModel* GetContextMenu(
      extensions::ExtensionContextMenuModel::ContextMenuSource) override {
    ++get_context_menu_calls_;
    // Destroy the previous model just like ExtensionActionViewModel does.
    menu_ = std::make_unique<ui::SimpleMenuModel>(this);
    menu_->AddItem(1, u"Unpin");
    return menu_.get();
  }
  void ExecuteUserAction(InvocationSource) override {}
  bool CanHandleAccelerators() const override { return false; }
  bool TryHandleAcceleratorPress() override { return false; }
  void TriggerPopupForAPI(ShowPopupCallback) override {}
  extensions::SitePermissionsHelper::SiteInteraction GetSiteInteraction(
      content::WebContents*) const override {
    return extensions::SitePermissionsHelper::SiteInteraction::kNone;
  }

  // ui::SimpleMenuModel::Delegate:
  void ExecuteCommand(int command_id, int event_flags) override {
    ui::SimpleMenuModel* const active_menu = menu_.get();
    ++menu_executions_;
    if (on_toggle_pin_) {
      on_toggle_pin_.Run();
    }
    // The live menu model must NOT have been destroyed/replaced during
    // OnPinnedActionsChanged / tile rebuild.
    execute_survived_alive_ = (menu_.get() == active_menu);
  }

 private:
  const std::string id_;
  std::unique_ptr<ui::SimpleMenuModel> menu_;
  base::RepeatingClosure on_toggle_pin_;
  int get_context_menu_calls_ = 0;
  int menu_executions_ = 0;
  bool execute_survived_alive_ = false;
};

using AuxSitePanelTest = views::ViewsTestBase;


// Context menus are created lazily on right-click, never during tile rebuilds,
// so unpinning and repinning an extension never destroys a live
// ExtensionContextMenuModel mid-ExecuteCommand.
TEST_F(AuxSitePanelTest, LazyExtensionContextMenuSurvivesUnpinAndRepin) {
  auto widget =
      CreateTestWidget(views::Widget::InitParams::CLIENT_OWNS_WIDGET);
  widget->Show();

  FakeExtensionActionViewModel action("ext-test-id");
  ExtensionActionContextMenuRunner runner;

  // Rebuilding tiles without right-clicking must not request a context menu.
  EXPECT_EQ(action.get_context_menu_calls(), 0);
  EXPECT_FALSE(runner.IsRunning());

  bool rebuild_ran = false;
  action.SetOnTogglePin(base::BindLambdaForTesting([&]() {
    // Simulates OnPinnedActionsChanged() -> SitePanelView::BuildTiles():
    // rebuilding tiles does NOT call action.GetContextMenu() and does NOT tear
    // down the active runner.
    rebuild_ran = true;
    EXPECT_TRUE(runner.IsRunning());
  }));

  // First right-click (e.g. Unpin).
  ASSERT_TRUE(runner.Show(widget.get(), &action, gfx::Point(20, 20),
                          ui::mojom::MenuSourceType::kMouse,
                          views::MenuRunner::HAS_MNEMONICS));
  EXPECT_EQ(action.get_context_menu_calls(), 1);
  EXPECT_TRUE(runner.IsRunning());
  EXPECT_EQ(runner.active_action_id(), "ext-test-id");

  ASSERT_NE(action.current_menu(), nullptr);
  action.current_menu()->ActivatedAt(0);
  EXPECT_TRUE(rebuild_ran);
  EXPECT_EQ(action.menu_executions(), 1);
  EXPECT_TRUE(action.execute_survived_alive());

  // Second right-click (e.g. Repin): releases the prior MenuRunner BEFORE
  // calling GetContextMenu() so no dangling MenuModel pointer remains.
  ASSERT_TRUE(runner.Show(widget.get(), &action, gfx::Point(20, 20),
                          ui::mojom::MenuSourceType::kMouse,
                          views::MenuRunner::HAS_MNEMONICS));
  EXPECT_EQ(action.get_context_menu_calls(), 2);
  EXPECT_TRUE(runner.IsRunning());
  action.current_menu()->ActivatedAt(0);
  EXPECT_EQ(action.menu_executions(), 2);
  EXPECT_TRUE(action.execute_survived_alive());

  // Removing the action closes the active MenuRunner cleanly.
  runner.OnActionRemoved("ext-test-id");
  EXPECT_FALSE(runner.IsRunning());
  EXPECT_TRUE(runner.active_action_id().empty());
}

// BridgedContentView is an unflipped NSView
// (bottom-left origin). Views widget coordinates (top-left origin) must flip Y
// against view_height and use NSRectEdgeMinY so the macOS Share sheet anchors
// below the Site Controls button rather than at the bottom of the sidebar.
TEST(AuxSharePickerPlacementTest, FlipsYForUnflippedCocoaContentView) {
  // Vertical sidebar: Site Controls button near top of a 900pt-tall window.
  const gfx::Rect vertical_anchor(212, 48, 28, 28);
  const SharePickerPlacement vertical = ComputeSharePickerPlacement(
      vertical_anchor, /*view_height=*/900.f, /*is_flipped=*/false);
  EXPECT_FLOAT_EQ(vertical.rect.x(), 212.f);
  EXPECT_FLOAT_EQ(vertical.rect.y(), 900.f - 76.f);
  EXPECT_FLOAT_EQ(vertical.rect.width(), 28.f);
  EXPECT_FLOAT_EQ(vertical.rect.height(), 28.f);
  EXPECT_FALSE(vertical.prefer_max_y);

  // Horizontal toolbar: Site Controls button near top-right of an 800pt window.
  const gfx::Rect horizontal_anchor(1100, 12, 28, 28);
  const SharePickerPlacement horizontal = ComputeSharePickerPlacement(
      horizontal_anchor, /*view_height=*/800.f, /*is_flipped=*/false);
  EXPECT_FLOAT_EQ(horizontal.rect.x(), 1100.f);
  EXPECT_FLOAT_EQ(horizontal.rect.y(), 800.f - 40.f);
  EXPECT_FALSE(horizontal.prefer_max_y);

  // Flipped NSView preserves top-left Y and uses NSRectEdgeMaxY.
  const SharePickerPlacement flipped = ComputeSharePickerPlacement(
      vertical_anchor, /*view_height=*/900.f, /*is_flipped=*/true);
  EXPECT_FLOAT_EQ(flipped.rect.x(), 212.f);
  EXPECT_FLOAT_EQ(flipped.rect.y(), 48.f);
  EXPECT_TRUE(flipped.prefer_max_y);
}

// Blink's WebAutocorrectByDefault sets
// TEXT_INPUT_FLAG_AUTOCORRECT_OFF on <input type="email">, <input type="url">,
// and <input autocorrect="off"> (including Apple Account / App Store Connect).
// macOS user Text Replacements must remain enabled on those inputs while still
// gating smart quotes/dashes on autocorrect/spellcheck and blocking passwords.
TEST_F(AuxSitePanelTest,
       AllowsSystemTextReplacementsOnEmailAndAutocorrectOffInputs) {
  Class cocoa_class = NSClassFromString(@"RenderWidgetHostViewCocoa");
  ASSERT_NE(cocoa_class, nil);
  id<AuxRenderWidgetHostViewCocoaTestProxy> view =
      [[cocoa_class alloc] initWithHost:nullptr withHostHelper:nullptr];
  ASSERT_NE(view, nil);

  NSMenuItem* replacement_item = [[NSMenuItem alloc]
      initWithTitle:@"Text Replacement"
             action:@selector(toggleAutomaticTextReplacement:)
      keyEquivalent:@""];
  NSMenuItem* quotes_item = [[NSMenuItem alloc]
      initWithTitle:@"Smart Quotes"
             action:@selector(toggleAutomaticQuoteSubstitution:)
      keyEquivalent:@""];

  // <input type="email"> / App Store Connect email field (AUTOCORRECT_OFF).
  [view setTextInputType:ui::TEXT_INPUT_TYPE_EMAIL];
  [view setTextInputFlags:ui::TEXT_INPUT_FLAG_AUTOCORRECT_OFF];
  EXPECT_EQ([view allowedTextCheckingTypes], NSTextCheckingTypeReplacement);
  EXPECT_TRUE([view validateUserInterfaceItem:replacement_item]);
  EXPECT_FALSE([view validateUserInterfaceItem:quotes_item]);

  // <input type="text" autocorrect="off" spellcheck="false">
  [view setTextInputType:ui::TEXT_INPUT_TYPE_TEXT];
  [view setTextInputFlags:ui::TEXT_INPUT_FLAG_AUTOCORRECT_OFF |
                          ui::TEXT_INPUT_FLAG_SPELLCHECK_OFF];
  EXPECT_EQ([view allowedTextCheckingTypes], NSTextCheckingTypeReplacement);
  EXPECT_TRUE([view validateUserInterfaceItem:replacement_item]);
  EXPECT_FALSE([view validateUserInterfaceItem:quotes_item]);

  // Regular <textarea> / <input type="text"> allows replacements + quotes/dash.
  [view setTextInputType:ui::TEXT_INPUT_TYPE_TEXT_AREA];
  [view setTextInputFlags:0];
  EXPECT_EQ([view allowedTextCheckingTypes],
            NSTextCheckingTypeReplacement | NSTextCheckingTypeQuote |
                NSTextCheckingTypeDash);
  EXPECT_TRUE([view validateUserInterfaceItem:replacement_item]);
  EXPECT_TRUE([view validateUserInterfaceItem:quotes_item]);

  // Password inputs and formerly-password inputs must never allow replacements.
  [view setTextInputType:ui::TEXT_INPUT_TYPE_PASSWORD];
  [view setTextInputFlags:0];
  EXPECT_EQ([view allowedTextCheckingTypes], 0u);
  EXPECT_FALSE([view validateUserInterfaceItem:replacement_item]);

  [view setTextInputType:ui::TEXT_INPUT_TYPE_TEXT];
  [view setTextInputFlags:ui::TEXT_INPUT_FLAG_HAS_BEEN_PASSWORD];
  EXPECT_EQ([view allowedTextCheckingTypes], 0u);
  EXPECT_FALSE([view validateUserInterfaceItem:replacement_item]);

  [view setTextInputType:ui::TEXT_INPUT_TYPE_NONE];
  [view setTextInputFlags:0];
  EXPECT_EQ([view allowedTextCheckingTypes], 0u);

  [view setHostDisconnected];
}

// Aux-originated macOS notifications route
// their Settings action to Aux's Settings › Notifications screen, while normal
// websites and third-party extensions keep standard site notification routing.
TEST(AuxNotificationSettingsRoutingTest, IdentifiesOnlyAuxNotificationOrigins) {
  const GURL aux_origin(std::string("chrome-extension://") + kAgentExtensionId +
                        "/");
  const GURL aux_offscreen(std::string("chrome-extension://") +
                           kAgentExtensionId + "/notification.html");
  EXPECT_TRUE(NotificationCommon::IsAuxNotificationOrigin(aux_origin));
  EXPECT_TRUE(NotificationCommon::IsAuxNotificationOrigin(aux_offscreen));

  EXPECT_FALSE(NotificationCommon::IsAuxNotificationOrigin(
      GURL("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/")));
  EXPECT_FALSE(NotificationCommon::IsAuxNotificationOrigin(
      GURL("https://example.com/")));
  EXPECT_FALSE(NotificationCommon::IsAuxNotificationOrigin(GURL()));
}

}  // namespace
}  // namespace aux
