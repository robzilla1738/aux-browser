// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_space_menu.h"
#include <algorithm>
#include <limits>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <utility>
#include <vector>
#include "base/callback_list.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/i18n/rtl.h"
#include "base/logging.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/scoped_observation.h"
#include "base/strings/escape.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "base/types/expected.h"
#include "base/uuid.h"
#include "base/values.h"
#include "chrome/app/chrome_command_ids.h"
#include "chrome/browser/aux/organization/organization_model.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/aux/organization/organization_service.h"
#include "chrome/browser/aux/organization/space_directory.h"
#include "chrome/browser/aux/profile_identity.h"
#include "chrome/browser/aux/routing/routing_service.h"
#include "chrome/browser/bookmarks/bookmark_model_factory.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/extensions/api/aux_browser_import/extension_import.h"
#include "chrome/browser/profiles/delete_profile_helper.h"
#include "chrome/browser/profiles/keep_alive/profile_keep_alive_types.h"
#include "chrome/browser/profiles/keep_alive/scoped_profile_keep_alive.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/profiles/profile_metrics.h"
#include "chrome/browser/profiles/profile_window.h"
#include "mojo/public/cpp/bindings/callback_helpers.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/ui/aux_feature_commands.h"
#include "chrome/browser/ui/aux_keyboard_shortcuts.h"
#include "chrome/browser/ui/browser.h"
#include "chrome/browser/ui/browser_tabstrip.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/tabs/vertical_tab_strip_state_controller.h"
#include "chrome/browser/ui/toasts/api/toast_id.h"
#include "chrome/browser/ui/toasts/toast_controller.h"
#include "chrome/browser/ui/toasts/toast_service.h"
#include "chrome/browser/ui/views/frame/aux_chat_navigation.h"
#include "chrome/browser/ui/views/frame/aux_emoji_picker.h"
#include "chrome/browser/ui/views/frame/aux_native_task_feed.h"
#include "chrome/browser/ui/views/frame/aux_open_space.h"
#include "chrome/browser/ui/views/frame/aux_organization_ui_commands.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/aux_profile_switch_request.h"
#include "chrome/browser/ui/views/frame/aux_shared_collections.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_toast.h"
#include "chrome/browser/ui/views/frame/aux_space_bookmarks.h"
#include "chrome/browser/ui/views/frame/aux_space_create_view.h"
#include "chrome/browser/ui/views/frame/aux_theme_picker.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/frame/top_container_view.h"
#include "chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h"
#include "chrome/browser/ui/views/tabs/shared/rounded_scroll_bar.h"
#include "chrome/grit/generated_resources.h"
#include "components/bookmarks/browser/base_bookmark_model_observer.h"
#include "components/bookmarks/browser/bookmark_model.h"
#include "components/constrained_window/constrained_window_views.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/web_contents.h"
#include "extensions/browser/extension_registry.h"
#include "extensions/common/extension.h"
#include "extensions/common/extension_urls.h"
#include "extensions/common/manifest_handlers/manifest_url_handlers.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/models/dialog_model.h"
#include "ui/base/models/dialog_model_field.h"
#include "ui/base/mojom/dialog_button.mojom.h"
#include "ui/base/mojom/menu_source_type.mojom.h"
#include "ui/base/window_open_disposition.h"
#include "ui/gfx/font.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/size.h"
#include "ui/views/bubble/bubble_border.h"
#include "ui/views/bubble/bubble_dialog_delegate_view.h"
#include "ui/views/bubble/bubble_dialog_model_host.h"
#include "ui/views/controls/button/checkbox.h"
#include "ui/views/controls/label.h"
#include "chrome/browser/ui/views/frame/aux_action_menu.h"
#include "ui/views/controls/scroll_view.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/layout/fill_layout.h"
#include "ui/views/view.h"
#include "ui/views/widget/widget.h"
#include "url/gurl.h"
namespace aux {
namespace {
// The Share items are AuxSharedCollections::Command's, in its order, from kShare.
enum Command {
  kTheme = 1, kIcon, kRename, kSyncAndExport, kNewSpace, kDelete, kMoveLeft, kMoveRight,
  kShare, kCopyShareLink, kStopSharing, kStopFollowing,
  kUseSeparateSignIns, kShareSignIns, kDuplicate,
  kShareSignInsFirst = 1000,
  kDuplicateFirst = 2000,
  // All of them below the browser's own (IDC_* and kAux*), so they can share a menu.
  kCommandEnd = 3000,
};
static_assert(kCommandEnd < IDC_MinimumLabelValue);
static_assert(kStopFollowing - kShare ==
              static_cast<int>(AuxSharedCollections::Command::kStopFollowing));

constexpr size_t kMoveBatchCommands = 512;
constexpr size_t kMoveBatchFingerprint = 120 * 1024;
constexpr int kMoveExtensionsListHeight = 128;
bool g_move_in_flight = false;

const organization::Snapshot* Snapshot(BrowserWindowInterface& browser) {
  auto* owner = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(
      browser.GetProfile());
  return owner && owner->model() ? &owner->model()->snapshot() : nullptr;
}
std::optional<organization::Space> FindSpace(BrowserWindowInterface& browser,
                                             const std::string& id) {
  const auto* snapshot = Snapshot(browser);
  if (!snapshot) return std::nullopt;
  const auto found = snapshot->spaces.find(id);
  return found == snapshot->spaces.end() ? std::nullopt
                                         : std::make_optional(found->second);
}
// Status for a refused write: the sidebar has no other place to say it.
void Report(base::WeakPtr<BrowserWindowInterface> browser,
            organization::CommitResult result) {
  if (!browser || result.error == organization::Error::kNone ||
      result.error == organization::Error::kReplay)
    return;
  if (auto* view = BrowserView::GetBrowserViewForBrowser(browser.get()))
    constrained_window::ShowBrowserModal(
        ui::DialogModel::Builder()
            .SetTitle(OrganizationErrorMessage(result.error))
            .AddOkButton(base::DoNothing())
            .Build(),
        view->GetNativeWindow());
}
struct CopiedSpaceEntries {
  std::vector<organization::Command> commands;
  // Old logical entry ID -> new logical entry ID for folders and tabs.
  std::map<std::string, std::string> entry_id_map;
};

// The Space's pins and open entries as creation + metadata commands for another
// group, parents first; folders get new ids there and tabs open fresh with that
// group's sign-ins. Creation commands keep their source scope until the new
// Space has an id; metadata commands keep an empty space_id.
CopiedSpaceEntries CopySpaceEntries(const organization::Snapshot& snapshot,
                                    const std::string& id) {
  CopiedSpaceEntries out;
  const auto copy = [&](const auto& self, const std::string& scope, const std::string& parent,
                        const std::string& new_parent) -> void {
    const bool pin_scope = organization::IsPinScope(scope);
    for (const auto& child : organization::OrderedChildren(snapshot, scope, parent)) {
      const auto& entry = snapshot.entries.at(child);
      const bool folder = entry.kind == organization::EntryKind::kFolder;
      organization::Command command;
      command.action = folder ? organization::Action::kCreateFolder
                              : organization::Action::kCreateTab;
      command.id = base::Uuid::GenerateRandomV4().AsLowercaseString();
      command.space_id = scope;
      command.parent_id = new_parent;
      command.title = entry.title;
      command.index = std::numeric_limits<uint64_t>::max();
      std::string launch_url;
      std::string current_url;
      if (!folder) {
        launch_url = !entry.launch_url.empty() ? entry.launch_url : entry.current_url;
        current_url = !entry.current_url.empty() ? entry.current_url : launch_url;
        if (launch_url.empty() || launch_url.size() > 32768 || !GURL(launch_url).is_valid())
          continue;
        command.url = launch_url;
        command.title_mode = entry.title_mode;
      }
      const std::string new_id = command.id;
      out.entry_id_map.emplace(child, new_id);
      out.commands.push_back(std::move(command));
      if (!folder && current_url != launch_url && current_url.size() <= 32768 &&
          GURL(current_url).is_valid()) {
        organization::Command update_url;
        update_url.action = organization::Action::kUpdateTabUrl;
        update_url.id = new_id;
        update_url.url = current_url;
        out.commands.push_back(std::move(update_url));
      }
      if (!pin_scope && entry.keep_in_space) {
        organization::Command keep;
        keep.action = organization::Action::kSetKeepInSpace;
        keep.id = new_id;
        keep.value = true;
        out.commands.push_back(std::move(keep));
      }
      if (folder) {
        if (!entry.icon.empty()) {
          organization::Command icon;
          icon.action = organization::Action::kSetFolderIcon;
          icon.id = new_id;
          icon.icon = entry.icon;
          out.commands.push_back(std::move(icon));
        }
        if (entry.collapsed) {
          organization::Command collapsed;
          collapsed.action = organization::Action::kSetFolderCollapsed;
          collapsed.id = new_id;
          collapsed.value = true;
          out.commands.push_back(std::move(collapsed));
        }
        self(self, scope, child, new_id);
      }
    }
  };
  copy(copy, organization::PinScope(id), std::string(), std::string());
  copy(copy, id, std::string(), std::string());
  return out;
}

void ShowMoveToast(BrowserWindowInterface* browser, std::u16string message) {
  if (!browser || message.empty()) return;
  auto* view = BrowserView::GetBrowserViewForBrowser(browser);
  const auto* layout = tabs::VerticalTabStripStateController::From(browser);
  auto* region = view && layout && layout->ShouldDisplayVerticalTabs()
                     ? view->vertical_tab_strip_region_view()
                     : nullptr;
  if (auto* toast = region ? region->aux_toast() : nullptr; toast && toast->CanShow()) {
    toast->ShowPassing(message);
    return;
  }
  auto* service = ToastService::From(browser);
  auto* controller = service ? service->toast_controller() : nullptr;
  if (!controller) return;
  ToastParams params(ToastId::kAuxShareNote);
  params.body_string_override = std::move(message);
  controller->MaybeShowToast(std::move(params));
}
// Name and icon are one command; each change keeps the other as it is now.
void UpdateSpace(base::WeakPtr<BrowserWindowInterface> browser, std::string id,
                 std::optional<std::u16string> name,
                 std::optional<std::u16string> icon) {
  if (!browser) return;
  const auto space = FindSpace(*browser, id);
  if (!space) return;
  organization::Command command;
  command.action = organization::Action::kRenameSpace;
  command.id = id;
  command.title = name ? base::UTF16ToUTF8(*name) : space->name;
  command.icon = icon ? base::UTF16ToUTF8(*icon) : space->icon;
  if (command.title.empty() ||
      (command.title == space->name && command.icon == space->icon))
    return;
  RunOrganizationCommands(browser, {std::move(command)},
                          base::BindOnce(&Report, browser));
}
}  // namespace

void EditAuxSpaceTheme(BrowserWindowInterface& browser, views::View& anchor,
                       const std::string& id) {
  const auto space = FindSpace(browser, id);
  if (!space) return;
  // Show the Space whose theme is being edited so the preview uses the right background.
  if (auto* window = AuxOrganizationWindowController::FromBrowser(&browser))
    window->SelectSpace(id);
  ShowAuxThemePicker(&anchor, browser.GetProfile(), id,
                     l10n_util::GetStringFUTF16(IDS_AUX_THEME_FOR_SPACE,
                                                base::UTF8ToUTF16(space->name)));
}

base::WeakPtr<views::Widget> ChangeAuxSpaceIcon(
    BrowserWindowInterface& browser, views::View& anchor, const std::string& id,
    base::OnceClosure closed, base::OnceClosure picked) {
  const auto space = FindSpace(browser, id);
  if (!space) return nullptr;
  return ShowAuxEmojiPicker(&anchor, base::BindOnce(
      [](base::WeakPtr<BrowserWindowInterface> browser, std::string id,
         base::OnceClosure picked, std::u16string icon) {
        UpdateSpace(browser, std::move(id), std::nullopt, std::move(icon));
        if (picked) std::move(picked).Run();
      },
      browser.GetWeakPtr(), id, std::move(picked)), base::UTF8ToUTF16(space->icon),
      std::move(closed));
}

void RenameAuxSpace(BrowserWindowInterface& browser, views::View& anchor,
                    const std::string& id) {
  const auto space = FindSpace(browser, id);
  if (!space) return;
  ShowOrganizationNameDialog(anchor, l10n_util::GetStringUTF16(IDS_AUX_RENAME_SPACE),
      base::UTF8ToUTF16(space->name), std::nullopt,
      base::BindOnce([](base::WeakPtr<BrowserWindowInterface> browser, std::string id,
                        std::u16string name, std::u16string) {
        if (!name.empty()) UpdateSpace(browser, std::move(id), std::move(name), std::nullopt);
      }, browser.GetWeakPtr(), id));
}

namespace {
// After the window has moved on: the main group keeps its data (the agent and
// the Aux account live there), so its Space retires and its pages close; an
// isolated group's profile is deleted, closing its windows with it.
void FinishDeletingFinalSpace(base::WeakPtr<BrowserWindowInterface> source,
                              std::string group, std::string id) {
  if (organization::IsIsolatedGroup(group)) {
    g_browser_process->profile_manager()->GetDeleteProfileHelper()
        .MaybeScheduleProfileForDeletion(organization::GroupPath(group), base::DoNothing(),
                                         ProfileMetrics::DELETE_PROFILE_USER_MANAGER);
    return;
  }
  organization::Command retire;
  retire.action = organization::Action::kRetireSpace;
  retire.id = id;
  RunOrganizationCommands(source, {std::move(retire)}, base::BindOnce(
      [](base::WeakPtr<BrowserWindowInterface> source, std::string id,
         organization::CommitResult result) {
        if (source && result.error == organization::Error::kNone) {
          aux_theme::SaveTokens(source->GetProfile(), id, std::nullopt);
          // The window stays put away behind the one in use, with an empty New
          // Tab in place of the deleted Space's pages.
          auto* model = source->GetTabStripModel();
          chrome::AddTabAt(source.get(), GURL(), -1, true);
          for (int i = model->count() - 1; i >= 0; --i)
            if (i != model->active_index()) model->CloseWebContentsAt(i, TabCloseTypes::CLOSE_NONE);
        }
        Report(source, result);
      }, source, std::move(id)));
}

// The last Space of its data group: its tabs can't move into another group's
// sign-ins, so they close, and the window goes to the Space next to it.
void DeleteFinalAuxSpace(BrowserWindowInterface& browser, const std::string& id) {
  auto* view = BrowserView::GetBrowserViewForBrowser(&browser);
  const auto directory = organization::ReadSpaceDirectory();
  const auto at = std::ranges::find(directory, id, &organization::DirectorySpace::id);
  if (!view || at == directory.end() || directory.size() < 2) return;
  const auto& target = at + 1 != directory.end() ? *(at + 1) : *(at - 1);
  auto dialog = ui::DialogModel::Builder()
      .SetInternalName("AuxDeleteSpaceDialog")
      .SetTitle(l10n_util::GetStringFUTF16(IDS_AUX_DELETE_SPACE_TITLE,
                                           base::UTF8ToUTF16(at->name)))
      .AddParagraph(ui::DialogModelLabel(l10n_util::GetStringUTF16(
          organization::IsIsolatedGroup(at->group) ? IDS_AUX_DELETE_SPACE_WIPE
                                                   : IDS_AUX_DELETE_SPACE_CLOSE)))
      .AddOkButton(base::BindOnce(
          [](base::WeakPtr<BrowserWindowInterface> browser, std::string group,
             std::string id, std::string target_group, std::string target) {
            // Re-read at commit: the Space must still be its group's last.
            const auto* snapshot = browser ? Snapshot(*browser) : nullptr;
            if (!snapshot || snapshot->spaces.size() != 1 || !snapshot->spaces.contains(id))
              return;
            ProfileSwitchRequest::Dispatch(browser, organization::GroupPath(target_group),
                base::BindOnce(
                    [](base::WeakPtr<BrowserWindowInterface> source, std::string group,
                       std::string id, std::string target, Browser* switched) {
                      if (!switched) return;
                      if (auto* window = AuxOrganizationWindowController::FromBrowser(switched))
                        window->SelectSpace(target);
                      FinishDeletingFinalSpace(source, std::move(group), std::move(id));
                    },
                    browser, std::move(group), std::move(id), std::move(target)));
          },
          browser.GetWeakPtr(), at->group, id, target.group, target.id),
          ui::DialogModel::Button::Params()
              .SetLabel(l10n_util::GetStringUTF16(IDS_AUX_DELETE_SPACE_BUTTON))
              .SetStyle(ui::ButtonStyle::kProminent))
      .AddCancelButton(base::DoNothing(),
          ui::DialogModel::Button::Params().SetLabel(l10n_util::GetStringUTF16(IDS_AUX_CANCEL)))
      .Build();
  constrained_window::ShowBrowserModal(std::move(dialog), view->GetNativeWindow());
}
}  // namespace

void DeleteAuxSpace(BrowserWindowInterface& browser, const std::string& id) {
  const auto* snapshot = Snapshot(browser);
  auto* view = BrowserView::GetBrowserViewForBrowser(&browser);
  if (!snapshot || !view || !snapshot->spaces.contains(id)) return;
  if (snapshot->spaces.size() == 1) {
    DeleteFinalAuxSpace(browser, id);
    return;
  }
  std::vector<organization::Space> spaces;
  for (const auto& [space_id, space] : snapshot->spaces) spaces.push_back(space);
  std::ranges::sort(spaces, {}, &organization::Space::order);
  const auto at = std::ranges::find(spaces, id, &organization::Space::id);
  // Open tabs go to the Space next to it: the one after, or else before.
  const auto& target = at + 1 != spaces.end() ? *(at + 1) : *(at - 1);
  const bool has_open = std::ranges::any_of(snapshot->entries, [&](const auto& item) {
    return item.second.space_id == id && !item.second.archived;
  });
  std::u16string body = has_open
      ? l10n_util::GetStringFUTF16(IDS_AUX_DELETE_SPACE_MOVE, base::UTF8ToUTF16(target.name))
      : l10n_util::GetStringUTF16(IDS_AUX_DELETE_SPACE_EMPTY);
  auto dialog = ui::DialogModel::Builder()
      .SetInternalName("AuxDeleteSpaceDialog")
      .SetTitle(l10n_util::GetStringFUTF16(IDS_AUX_DELETE_SPACE_TITLE,
                                           base::UTF8ToUTF16(at->name)))
      .AddParagraph(ui::DialogModelLabel(body))
      .AddOkButton(base::BindOnce(
          [](base::WeakPtr<BrowserWindowInterface> browser, std::string id,
             std::string target) {
            if (!browser) return;
            const auto* snapshot = Snapshot(*browser);
            if (!snapshot || !snapshot->spaces.contains(id) ||
                !snapshot->spaces.contains(target))
              return;
            // Re-read at commit: everything still open moves, in order.
            std::vector<const organization::Entry*> open;
            for (const auto& [entry_id, entry] : snapshot->entries)
              if (entry.space_id == id && entry.parent_id.empty() && !entry.archived)
                open.push_back(&entry);
            std::ranges::sort(open, {}, &organization::Entry::order);
            std::vector<organization::Command> commands;
            for (const auto* entry : open) {
              organization::Command move;
              move.action = organization::Action::kMoveEntry;
              move.id = entry->id;
              move.space_id = target;
              move.index = std::numeric_limits<uint64_t>::max();
              commands.push_back(std::move(move));
            }
            organization::Command remove;
            remove.action = organization::Action::kDeleteSpace;
            remove.id = id;
            commands.push_back(std::move(remove));
            // Windows showing it move to the neighbour once the delete is
            // saved (AuxOrganizationWindowController::Reconcile); a refused
            // delete leaves everyone where they were.
            RunOrganizationCommands(browser, std::move(commands), base::BindOnce(
                [](base::WeakPtr<BrowserWindowInterface> browser, std::string id,
                   std::string target, organization::CommitResult result) {
                  if (browser && result.error == organization::Error::kNone) {
                    aux_theme::SaveTokens(browser->GetProfile(), id, std::nullopt);
                    HandOverSpaceBookmarks(*browser->GetProfile(), id, target);
                  }
                  Report(browser, result);
                }, browser, id, target));
          },
          browser.GetWeakPtr(), id, target.id),
          ui::DialogModel::Button::Params()
              .SetLabel(l10n_util::GetStringUTF16(IDS_AUX_DELETE_SPACE_BUTTON))
              .SetStyle(ui::ButtonStyle::kProminent))
      .AddCancelButton(base::DoNothing(),
          ui::DialogModel::Button::Params().SetLabel(l10n_util::GetStringUTF16(IDS_AUX_CANCEL)))
      .Build();
  constrained_window::ShowBrowserModal(std::move(dialog), view->GetNativeWindow());
}

void DeleteAuxSpaceInGroup(BrowserWindowInterface& browser, const std::string& group,
                           const std::string& id) {
  if (organization::GroupOf(browser.GetProfile()->GetOriginalProfile()->GetPath()) == group) {
    DeleteAuxSpace(browser, id);
    return;
  }
  const auto directory = organization::ReadSpaceDirectory();
  const auto at = std::ranges::find_if(directory, [&](const organization::DirectorySpace& space) {
    return space.group == group && space.id == id;
  });
  auto* view = BrowserView::GetBrowserViewForBrowser(&browser);
  if (!view || at == directory.end() || directory.size() < 2) return;
  const bool only = std::ranges::count(directory, group, &organization::DirectorySpace::group) == 1;
  if (!organization::IsIsolatedGroup(group) || !only) {
    // Its group holds other Spaces: open it, and confirm there, where its tabs can move.
    ProfileSwitchRequest::Dispatch(browser.GetWeakPtr(), organization::GroupPath(group), base::BindOnce(
        [](std::string id, Browser* switched) {
          if (!switched) return;
          if (auto* window = AuxOrganizationWindowController::FromBrowser(switched)) window->SelectSpace(id);
          DeleteAuxSpace(*switched, id);
        }, id));
    return;
  }
  // An isolated Space with its own sign-ins: deleting it deletes them.
  auto dialog = ui::DialogModel::Builder()
      .SetInternalName("AuxDeleteSpaceDialog")
      .SetTitle(l10n_util::GetStringFUTF16(IDS_AUX_DELETE_SPACE_TITLE, base::UTF8ToUTF16(at->name)))
      .AddParagraph(ui::DialogModelLabel(l10n_util::GetStringUTF16(IDS_AUX_DELETE_SPACE_WIPE)))
      .AddOkButton(base::BindOnce(
          [](std::string group, std::string id) {
            // Re-read at commit: it must still be its group's only Space.
            const auto directory = organization::ReadSpaceDirectory();
            if (std::ranges::count(directory, group, &organization::DirectorySpace::group) != 1 ||
                !std::ranges::contains(directory, id, &organization::DirectorySpace::id))
              return;
            g_browser_process->profile_manager()->GetDeleteProfileHelper().MaybeScheduleProfileForDeletion(
                organization::GroupPath(group), base::DoNothing(), ProfileMetrics::DELETE_PROFILE_USER_MANAGER);
          },
          group, id),
          ui::DialogModel::Button::Params()
              .SetLabel(l10n_util::GetStringUTF16(IDS_AUX_DELETE_SPACE_BUTTON))
              .SetStyle(ui::ButtonStyle::kProminent))
      .AddCancelButton(base::DoNothing(),
          ui::DialogModel::Button::Params().SetLabel(l10n_util::GetStringUTF16(IDS_AUX_CANCEL)))
      .Build();
  constrained_window::ShowBrowserModal(std::move(dialog), view->GetNativeWindow());
}

void DuplicateAuxSpace(BrowserWindowInterface& browser, const std::string& id,
                       const std::string& group) {
  const auto space = FindSpace(browser, id);
  const auto* snapshot = Snapshot(browser);
  if (!space || !snapshot) return;
  organization::Command command;
  command.action = organization::Action::kCreateSpace;
  command.id = base::Uuid::GenerateRandomV4().AsLowercaseString();
  command.title = space->name;
  command.icon = space->icon;
  command.index = std::numeric_limits<uint64_t>::max();
  auto* profile = browser.GetProfile();
  AuxSpaceCreateView::CreateSpaceInGroup(browser.GetWeakPtr(), organization::GroupPath(group),
      std::move(command),
      aux_theme::HasSpaceTheme(profile, id)
          ? std::make_optional(aux_theme::GetTokens(profile, id)) : std::nullopt,
      false, CopySpaceEntries(*snapshot, id).commands);
}

namespace {
// Crash-safe unified Space sign-in move engine ("Use separate sign-ins…" and
// "Share sign-ins with…"): Copy -> Commit -> Remap -> Evict.
// Owns itself from entry until Finish() fires the caller's callback once.
class SpaceSignInMover final : public bookmarks::BaseBookmarkModelObserver {
 public:
  SpaceSignInMover(base::WeakPtr<BrowserWindowInterface> browser,
                   std::string source_group,
                   std::string source_id,
                   std::string target_group,
                   std::u16string target_group_name,
                   MoveSpaceSignInsCallback done)
      : browser_(std::move(browser)),
        source_group_(std::move(source_group)),
        source_id_(std::move(source_id)),
        target_group_(std::move(target_group)),
        target_group_name_(std::move(target_group_name)),
        fresh_(target_group_.empty()),
        has_done_(static_cast<bool>(done)),
        done_(std::move(done)) {
    g_move_in_flight = true;
  }

  ~SpaceSignInMover() override {
    g_move_in_flight = false;
  }

  void Start() {
    if (!browser_) return Finish({false, {}, "Window closed"});
    const std::string active_group = organization::GroupOf(
        browser_->GetProfile()->GetOriginalProfile()->GetPath());
    if (active_group == source_group_) {
      AttachSourceProfile(browser_->GetProfile());
      return;
    }
    const base::FilePath source_path = organization::GroupPath(source_group_);
    if (source_path.empty()) return FailPreCommit("Source Space group not found");
    if (auto* manager = g_browser_process ? g_browser_process->profile_manager() : nullptr) {
      if (Profile* loaded = manager->GetProfileByPath(source_path)) {
        AttachSourceProfile(loaded);
        return;
      }
    }
    profiles::LoadProfileAsync(
        source_path,
        mojo::WrapCallbackWithDefaultInvokeIfNotRun(
            base::BindOnce(&SpaceSignInMover::OnSourceProfileLoaded, weak_.GetWeakPtr()),
            static_cast<Profile*>(nullptr)));
  }

 private:
  struct Batch {
    std::vector<organization::Command> commands;
    size_t fingerprint = 0;
  };

  // bookmarks::BaseBookmarkModelObserver:
  void BookmarkModelChanged() override {}
  void BookmarkModelLoaded(bool) override {
    bookmark_obs_.Reset();
    PostRetry();
  }
  void BookmarkModelBeingDeleted() override {
    bookmark_obs_.Reset();
  }

  void PostRetry() {
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&SpaceSignInMover::RetryCurrentPhase, weak_.GetWeakPtr()));
  }

  void RetryCurrentPhase() {
    switch (phase_) {
      case Phase::kWaitSource: WaitSourceReady(); break;
      case Phase::kWaitTarget: WaitTargetReady(); break;
      case Phase::kCommitTarget: CommitNextBatch(); break;
      case Phase::kCleanupSource: RunSourceCleanupCommand(); break;
      default: break;
    }
  }

  base::RepeatingClosure Retrier() {
    return base::BindRepeating(&SpaceSignInMover::PostRetry, weak_.GetWeakPtr());
  }

  void StartPhaseTimeout(const std::string& message) {
    if (timeout_.IsRunning()) return;
    timeout_.Start(FROM_HERE, base::Seconds(10),
                   base::BindOnce(&SpaceSignInMover::OnPhaseTimeout, weak_.GetWeakPtr(), message));
  }

  void ClearWaits() {
    org_sub_ = {};
    bookmark_obs_.Reset();
    timeout_.Stop();
  }

  void OnPhaseTimeout(std::string message) {
    ClearWaits();
    if (phase_ == Phase::kCleanupSource) {
      // Destination Space is already durably committed; finish cleanly.
      LOG(WARNING) << "Aux Space sign-in move source cleanup timed out: " << message;
      FinishCommitted();
      return;
    }
    FailPreCommit(std::move(message));
  }

  void AttachSourceProfile(Profile* profile) {
    if (!profile) return FailPreCommit("Could not load source Space group");
    source_profile_ = profile->GetWeakPtr();
    source_keep_alive_ = ScopedProfileKeepAlive::TryAcquire(
        profile, ProfileKeepAliveOrigin::kAuxOrganizationMove);
    WaitSourceReady();
  }

  void OnSourceProfileLoaded(Profile* profile) {
    AttachSourceProfile(profile);
  }

  void WaitSourceReady() {
    phase_ = Phase::kWaitSource;
    if (!browser_ || !source_profile_) return FailPreCommit("Window closed");
    Profile* profile = source_profile_.get();
    auto* owner = organization::OrganizationProfileServiceFactory::GetForProfile(profile);
    if (!owner) return FailPreCommit("Space storage unavailable");
    auto* model = owner->model();
    if (!model && owner->loading()) {
      org_sub_ = owner->ObserveReady(Retrier());
      StartPhaseTimeout("Timed out waiting for Space data");
      return;
    }
    if (!model || model->blocked()) return FailPreCommit("Space storage unavailable");
    if (model->pending()) {
      org_sub_ = model->ObserveSettled(Retrier());
      StartPhaseTimeout("Timed out waiting for pending Space save");
      return;
    }
    auto* bookmarks = BookmarkModelFactory::GetForBrowserContext(profile);
    if (bookmarks && !bookmarks->loaded()) {
      bookmark_obs_.Reset();
      bookmark_obs_.Observe(bookmarks);
      StartPhaseTimeout("Timed out waiting for bookmarks");
      return;
    }
    ClearWaits();
    ShowConfirmDialog();
  }

  void ShowConfirmDialog() {
    phase_ = Phase::kConfirm;
    auto* view = browser_ ? BrowserView::GetBrowserViewForBrowser(browser_.get()) : nullptr;
    auto* owner = source_profile_
        ? organization::OrganizationProfileServiceFactory::GetForProfileIfExists(
              source_profile_.get())
        : nullptr;
    const auto* snapshot = (owner && owner->model()) ? &owner->model()->snapshot() : nullptr;
    if (!view || !source_profile_ || !snapshot) return FailPreCommit("Window closed");
    const auto found = snapshot->spaces.find(source_id_);
    if (found == snapshot->spaces.end()) return FailPreCommit("Space no longer exists");
    const auto directory = organization::ReadSpaceDirectory();
    const auto at = std::ranges::find_if(directory, [&](const organization::DirectorySpace& s) {
      return s.group == source_group_ && s.id == source_id_;
    });
    if (at == directory.end()) return FailPreCommit("Space no longer exists");
    const auto peers = organization::GroupPeers(directory, *at);
    if (fresh_ && peers.empty()) {
      return FailPreCommit("This Space already has separate sign-ins");
    }
    if (!fresh_) {
      const auto target_it = std::ranges::find(directory, target_group_,
                                               &organization::DirectorySpace::group);
      if (target_it == directory.end()) return FailPreCommit("Target Space group not found");
      target_group_name_ = base::UTF8ToUTF16(target_it->name);
    }

    const std::u16string space_name = base::UTF8ToUTF16(found->second.name);
    std::u16string title;
    std::u16string body;
    std::u16string ok_label;
    if (fresh_) {
      const std::u16string peer_name = base::UTF8ToUTF16(peers.front().name);
      title = l10n_util::GetStringFUTF16(IDS_AUX_MOVE_SPACE_SEPARATE_TITLE, space_name);
      body = l10n_util::GetStringFUTF16(IDS_AUX_MOVE_SPACE_SEPARATE_BODY, space_name, peer_name);
      ok_label = l10n_util::GetStringUTF16(IDS_AUX_MOVE_SPACE_SEPARATE_BUTTON);
    } else {
      const bool sole_isolated = peers.empty() && organization::IsIsolatedGroup(source_group_);
      title = l10n_util::GetStringFUTF16(IDS_AUX_MOVE_SPACE_SHARE_TITLE, space_name,
                                         target_group_name_);
      if (sole_isolated) {
        body = l10n_util::GetStringFUTF16(IDS_AUX_MOVE_SPACE_SHARE_WIPE_BODY, space_name,
                                          target_group_name_);
      } else {
        const std::u16string old_group_name =
            !peers.empty() ? base::UTF8ToUTF16(peers.front().name) : space_name;
        body = l10n_util::GetStringFUTF16(IDS_AUX_MOVE_SPACE_SHARE_KEEP_BODY, space_name,
                                          target_group_name_, old_group_name);
      }
      ok_label = l10n_util::GetStringUTF16(IDS_AUX_MOVE_SPACE_SHARE_BUTTON);
    }

    auto builder = ui::DialogModel::Builder();
    builder.SetInternalName("AuxMoveSpaceSignInsDialog")
        .SetTitle(title)
        .AddParagraph(ui::DialogModelLabel(body));

    // When separating, offer enabled Web Store extensions to install cleanly.
    extension_boxes_.clear();
    if (fresh_) {
      struct ExtensionChoice {
        std::string id;
        std::u16string name;
        GURL update_url;
      };
      std::vector<ExtensionChoice> exts;
      if (auto* registry = extensions::ExtensionRegistry::Get(source_profile_.get())) {
        for (const auto& extension : registry->enabled_extensions()) {
          if (!extension->from_webstore() || !extension->is_extension()) continue;
          GURL update_url = extensions::ManifestURL::GetUpdateURL(extension.get());
          if (!update_url.is_valid()) {
            update_url = extension_urls::GetWebstoreUpdateUrl();
          }
          exts.push_back(
              {extension->id(), base::UTF8ToUTF16(extension->name()), std::move(update_url)});
        }
      }
      if (!exts.empty()) {
        auto section = std::make_unique<views::View>();
        section->SetLayoutManager(std::make_unique<views::BoxLayout>(
            views::BoxLayout::Orientation::kVertical, gfx::Insets(), 6))
            ->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kStretch);
        auto* header = section->AddChildView(std::make_unique<views::Label>(
            l10n_util::GetStringUTF16(IDS_AUX_SPACE_ADD_EXTENSIONS)));
        header->SetHorizontalAlignment(gfx::ALIGN_LEFT);
        const gfx::FontList font;
        header->SetFontList(font.Derive(12 - font.GetFontSize(), gfx::Font::NORMAL,
                                        gfx::Font::Weight::MEDIUM));
        auto list = std::make_unique<views::View>();
        list->SetLayoutManager(std::make_unique<views::BoxLayout>(
            views::BoxLayout::Orientation::kVertical, gfx::Insets::VH(2, 4), 4))
            ->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kStart);
        for (auto& ext : exts) {
          auto* box = list->AddChildView(std::make_unique<views::Checkbox>(ext.name));
          extension_boxes_.push_back({std::move(ext.id), std::move(ext.update_url), box});
        }
        auto* scroll = section->AddChildView(std::make_unique<views::ScrollView>());
        scroll->SetBackgroundColor(std::nullopt);
        scroll->SetHorizontalScrollBarMode(views::ScrollView::ScrollBarMode::kDisabled);
        scroll->SetVerticalScrollBar(std::make_unique<tabs::RoundedScrollBar>());
        scroll->SetOverflowGradientMask(views::ScrollView::GradientDirection::kVerticalLeading);
        scroll->ClipHeightTo(0, kMoveExtensionsListHeight);
        scroll->SetContents(std::move(list));
        builder.AddCustomField(std::make_unique<views::BubbleDialogModelHost::CustomView>(
            std::move(section), views::BubbleDialogModelHost::FieldType::kControl));
      }
    }

    builder
        .AddOkButton(base::BindOnce(&SpaceSignInMover::OnConfirmed, weak_.GetWeakPtr()),
                     ui::DialogModel::Button::Params()
                         .SetLabel(ok_label)
                         .SetStyle(ui::ButtonStyle::kProminent))
        .AddCancelButton(base::DoNothing(),
                         ui::DialogModel::Button::Params().SetLabel(
                             l10n_util::GetStringUTF16(IDS_AUX_CANCEL)))
        .SetDialogDestroyingCallback(
            base::BindOnce(&SpaceSignInMover::OnDialogDestroyed, weak_.GetWeakPtr()));
    constrained_window::ShowBrowserModal(builder.Build(), view->GetNativeWindow());
  }

  void OnDialogDestroyed() {
    extension_boxes_.clear();
    if (!confirmed_) {
      Finish({false, {}, {}});
    }
  }

  void OnConfirmed() {
    confirmed_ = true;
    for (const auto& entry : extension_boxes_) {
      if (entry.box && entry.box->GetChecked()) {
        extensions_to_install_.Append(
            base::DictValue()
                .Set("id", entry.id)
                .Set("updateUrl", entry.update_url.spec()));
      }
    }
    extension_boxes_.clear();

    if (!browser_ || !source_profile_) return FailPreCommit("Window closed");
    Profile* source_profile = source_profile_.get();
    auto* source_owner =
        organization::OrganizationProfileServiceFactory::GetForProfileIfExists(source_profile);
    const auto* snapshot =
        (source_owner && source_owner->model()) ? &source_owner->model()->snapshot() : nullptr;
    if (!snapshot || !snapshot->spaces.contains(source_id_))
      return FailPreCommit("Space no longer exists");
    const auto directory = organization::ReadSpaceDirectory();
    const auto at = std::ranges::find_if(directory, [&](const organization::DirectorySpace& s) {
      return s.group == source_group_ && s.id == source_id_;
    });
    if (at == directory.end()) return FailPreCommit("Space no longer exists");

    old_profile_id_ = aux::GetProfileId(source_profile);
    const auto& space = snapshot->spaces.at(source_id_);
    name_ = space.name;
    icon_ = space.icon;
    theme_ = aux_theme::HasSpaceTheme(source_profile, source_id_)
                 ? std::make_optional(aux_theme::GetTokens(source_profile, source_id_))
                 : std::nullopt;
    directory_index_ = static_cast<size_t>(at - directory.begin());
    copied_ = CopySpaceEntries(*snapshot, source_id_);
    bookmarks_ = SnapshotSpaceBookmarks(*source_profile, source_id_);

    // Capture logical entry IDs of this Space so their live tabs close cleanly on eviction.
    const std::string pin_scope = organization::PinScope(source_id_);
    for (const auto& [entry_id, entry] : snapshot->entries) {
      if (!entry.archived && (entry.space_id == source_id_ || entry.space_id == pin_scope))
        source_logical_ids_.push_back(entry_id);
    }

    // Choose neighbor Space for bookmark home promotion if this Space was home.
    if (snapshot->spaces.size() >= 2) {
      std::vector<organization::Space> ordered;
      for (const auto& [sid, s] : snapshot->spaces) ordered.push_back(s);
      std::ranges::sort(ordered, {}, &organization::Space::order);
      const auto pos = std::ranges::find(ordered, source_id_, &organization::Space::id);
      if (pos != ordered.end()) {
        surviving_space_id_ = (pos + 1 != ordered.end()) ? (pos + 1)->id : (pos - 1)->id;
      }
    }

    if (fresh_) {
      ProfileManager::CreateMultiProfileAsync(
          base::UTF8ToUTF16(name_), 0, false,
          base::BindOnce(&SpaceSignInMover::OnDestinationProfileCreated, weak_.GetWeakPtr()));
      return;
    }
    target_path_ = organization::GroupPath(target_group_);
    if (target_path_.empty()) return FailPreCommit("Target Space group not found");
    SwitchToDestination();
  }

  void OnDestinationProfileCreated(Profile* profile) {
    if (!profile) return FailPreCommit("Could not create isolated Space profile");
    target_path_ = profile->GetPath();
    SwitchToDestination();
  }

  void SwitchToDestination() {
    if (!browser_ || target_path_.empty()) return FailPreCommit("Window closed");
    if (browser_->GetProfile()->GetOriginalProfile()->GetPath() == target_path_) {
      target_browser_ = browser_;
      target_profile_ = browser_->GetProfile()->GetWeakPtr();
      target_keep_alive_ = ScopedProfileKeepAlive::TryAcquire(
          browser_->GetProfile(), ProfileKeepAliveOrigin::kAuxOrganizationMove);
      WaitTargetReady();
      return;
    }
    ProfileSwitchRequest::Dispatch(
        browser_, target_path_,
        base::BindOnce(&SpaceSignInMover::OnSwitchedToDestination, weak_.GetWeakPtr()));
  }

  void OnSwitchedToDestination(Browser* switched) {
    if (!switched) return FailPreCommit("Could not switch to destination Space group");
    target_browser_ = switched->GetWeakPtr();
    target_profile_ = switched->GetProfile()->GetWeakPtr();
    target_keep_alive_ = ScopedProfileKeepAlive::TryAcquire(
        switched->GetProfile(), ProfileKeepAliveOrigin::kAuxOrganizationMove);
    WaitTargetReady();
  }

  void WaitTargetReady() {
    phase_ = Phase::kWaitTarget;
    if (!target_browser_ || !target_profile_) return FailPreCommit("Destination window closed");
    auto* owner =
        organization::OrganizationProfileServiceFactory::GetForProfile(target_profile_.get());
    if (!owner) return FailPreCommit("Destination Space storage unavailable");
    auto* model = owner->model();
    if (!model && owner->loading()) {
      org_sub_ = owner->ObserveReady(Retrier());
      StartPhaseTimeout("Timed out waiting for destination Space storage");
      return;
    }
    if (!model || model->blocked()) return FailPreCommit("Destination Space storage unavailable");
    if (model->pending()) {
      org_sub_ = model->ObserveSettled(Retrier());
      StartPhaseTimeout("Timed out waiting for destination Space save");
      return;
    }
    auto* bookmarks = BookmarkModelFactory::GetForBrowserContext(target_profile_.get());
    if (bookmarks && !bookmarks->loaded()) {
      bookmark_obs_.Reset();
      bookmark_obs_.Observe(bookmarks);
      StartPhaseTimeout("Timed out waiting for destination bookmarks");
      return;
    }
    ClearWaits();
    PrepareDestinationBatches(*model);
    CommitNextBatch();
  }

  void PrepareDestinationBatches(const organization::OrganizationService& model) {
    const auto& snapshot = model.snapshot();
    target_had_no_spaces_ = snapshot.spaces.empty();
    organization::Command space_cmd;
    if (fresh_ && snapshot.spaces.size() == 1) {
      space_cmd.action = organization::Action::kRenameSpace;
      space_cmd.id = snapshot.spaces.begin()->first;
    } else {
      space_cmd.action = organization::Action::kCreateSpace;
      space_cmd.id = base::Uuid::GenerateRandomV4().AsLowercaseString();
      space_cmd.index = std::numeric_limits<uint64_t>::max();
    }
    space_cmd.title = name_;
    space_cmd.icon = icon_;
    new_space_id_ = space_cmd.id;
    target_group_ = organization::GroupOf(target_profile_->GetOriginalProfile()->GetPath());

    batches_.clear();
    next_batch_ = 0;
    const auto add_cmd = [&](organization::Command cmd) {
      const size_t size = organization::Fingerprint(cmd).size() + 16;
      if (batches_.empty() || batches_.back().commands.size() >= kMoveBatchCommands ||
          batches_.back().fingerprint + size > kMoveBatchFingerprint) {
        batches_.emplace_back();
      }
      batches_.back().fingerprint += size;
      batches_.back().commands.push_back(std::move(cmd));
    };
    add_cmd(std::move(space_cmd));
    for (auto& cmd : copied_.commands) {
      if (!cmd.space_id.empty()) {
        cmd.space_id = organization::IsPinScope(cmd.space_id)
                           ? organization::PinScope(new_space_id_)
                           : new_space_id_;
      }
      add_cmd(std::move(cmd));
    }
    copied_.commands.clear();
  }

  void CommitNextBatch() {
    phase_ = Phase::kCommitTarget;
    if (!target_browser_ || !target_profile_) return FailPreCommit("Destination window closed");
    auto* owner =
        organization::OrganizationProfileServiceFactory::GetForProfile(target_profile_.get());
    auto* model = owner ? owner->model() : nullptr;
    if (!owner || !model || model->blocked())
      return FailPreCommit("Destination Space storage unavailable");
    if (model->pending()) {
      org_sub_ = model->ObserveSettled(Retrier());
      StartPhaseTimeout("Timed out waiting for destination Space save");
      return;
    }
    ClearWaits();
    if (next_batch_ >= batches_.size()) {
      OnDestinationCommitted();
      return;
    }
    organization::Context context{model->snapshot().profile_id, owner->owner_generation(),
                                  model->snapshot().revision,
                                  base::Uuid::GenerateRandomV4().AsLowercaseString()};
    auto cmds = std::move(batches_[next_batch_].commands);
    if (cmds.size() == 1) {
      model->Execute(std::move(context), std::move(cmds.front()),
                     base::BindOnce(&SpaceSignInMover::OnBatchCommitted, weak_.GetWeakPtr()));
    } else {
      model->ExecuteBatch(std::move(context), std::move(cmds),
                          base::BindOnce(&SpaceSignInMover::OnBatchCommitted, weak_.GetWeakPtr()));
    }
  }

  void OnBatchCommitted(organization::CommitResult result) {
    if (result.error != organization::Error::kNone &&
        result.error != organization::Error::kReplay) {
      if (!has_done_) Report(target_browser_, result);
      return FailPreCommit(base::UTF16ToUTF8(OrganizationErrorMessage(result.error)));
    }
    ++next_batch_;
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&SpaceSignInMover::CommitNextBatch, weak_.GetWeakPtr()));
  }

  // COMMIT POINT REACHED: target Space is durably stored in destination profile.
  void OnDestinationCommitted() {
    phase_ = Phase::kRemapDaemon;
    if (target_profile_) {
      if (theme_) aux_theme::SaveTokens(target_profile_.get(), new_space_id_, theme_->Clone());
      const bool target_is_fresh_home = fresh_ || target_had_no_spaces_;
      WriteSpaceBookmarks(*target_profile_, new_space_id_, base::UTF8ToUTF16(name_),
                          target_is_fresh_home, bookmarks_);
      organization::MoveDirectorySpace(target_group_, new_space_id_, directory_index_);
      if (auto* window =
              target_browser_ ? AuxOrganizationWindowController::FromBrowser(target_browser_.get())
                              : nullptr) {
        window->SelectSpace(new_space_id_);
      }
      // Retarget routing profile index, keyboard shortcuts, and link-routing rules.
      routing::RememberProfile(target_profile_.get());
      RemapSpaceShortcutTarget(source_group_, source_id_, target_group_, new_space_id_);
      const std::string new_profile_id = aux::GetProfileId(target_profile_.get());
      if (!old_profile_id_.empty() && !new_profile_id.empty()) {
        routing::RemapSpaceRoutingRules(old_profile_id_, source_id_, new_profile_id, new_space_id_);
      }
    }
    StartDaemonRemap();
  }

  void StartDaemonRemap() {
    if (!target_profile_ || target_profile_->IsOffTheRecord()) {
      StartSourceCleanup();
      return;
    }
    daemon_attempts_ = 0;
    daemon_feed_ = std::make_unique<AuxNativeTaskFeed>(
        target_profile_.get(),
        base::BindRepeating(&SpaceSignInMover::OnDaemonFeedUpdated, weak_.GetWeakPtr()));
    AttemptDaemonRemap();
  }

  void AttemptDaemonRemap() {
    if (!daemon_feed_) {
      StartSourceCleanup();
      return;
    }
    ++daemon_attempts_;
    daemon_rpc_sent_ = false;
    timeout_.Stop();
    timeout_.Start(FROM_HERE, base::Seconds(5),
                   base::BindOnce(&SpaceSignInMover::OnDaemonRemapTimeout, weak_.GetWeakPtr()));
    if (daemon_feed_->snapshot().state == AuxNativeTaskFeed::State::kReady) {
      SendDaemonRemapRpc();
      return;
    }
    daemon_feed_->Refresh();
  }

  void OnDaemonFeedUpdated(const AuxNativeTaskFeed::Snapshot& snapshot) {
    if (phase_ != Phase::kRemapDaemon || daemon_rpc_sent_) return;
    if (snapshot.state == AuxNativeTaskFeed::State::kConnecting) return;
    if (snapshot.state != AuxNativeTaskFeed::State::kReady) {
      RetryOrContinueAfterDaemonRemap("daemon feed not ready");
      return;
    }
    SendDaemonRemapRpc();
  }

  void SendDaemonRemapRpc() {
    if (!daemon_feed_ || daemon_rpc_sent_) return;
    daemon_rpc_sent_ = true;
    base::DictValue entry_map;
    for (const auto& [old_id, new_id] : copied_.entry_id_map)
      entry_map.Set(old_id, new_id);
    base::DictValue input;
    input.Set("fromSpaceId", source_id_);
    input.Set("toSpaceId", new_space_id_);
    input.Set("entryMap", std::move(entry_map));
    daemon_feed_->Rpc(
        "spaces.remapSpace", /*mutation=*/true, std::move(input),
        base::BindOnce(&SpaceSignInMover::OnDaemonRemapReply, weak_.GetWeakPtr()));
  }

  void OnDaemonRemapReply(base::expected<base::Value, std::string> reply) {
    if (phase_ != Phase::kRemapDaemon) return;
    timeout_.Stop();
    if (reply.has_value()) {
      daemon_feed_.reset();
      StartSourceCleanup();
      return;
    }
    RetryOrContinueAfterDaemonRemap(reply.error());
  }

  void OnDaemonRemapTimeout() {
    if (phase_ != Phase::kRemapDaemon) return;
    RetryOrContinueAfterDaemonRemap("timed out");
  }

  void RetryOrContinueAfterDaemonRemap(const std::string& reason) {
    timeout_.Stop();
    if (daemon_attempts_ < 2 && target_profile_) {
      LOG(WARNING) << "Aux spaces.remapSpace failed (" << reason << "); retrying once";
      daemon_feed_ = std::make_unique<AuxNativeTaskFeed>(
          target_profile_.get(),
          base::BindRepeating(&SpaceSignInMover::OnDaemonFeedUpdated, weak_.GetWeakPtr()));
      base::SingleThreadTaskRunner::GetCurrentDefault()->PostDelayedTask(
          FROM_HERE, base::BindOnce(&SpaceSignInMover::AttemptDaemonRemap, weak_.GetWeakPtr()),
          base::Milliseconds(500));
      return;
    }
    LOG(WARNING) << "Aux spaces.remapSpace did not complete (" << reason
                 << "); proceeding with source cleanup";
    daemon_feed_.reset();
    StartSourceCleanup();
  }

  void StartSourceCleanup() {
    phase_ = Phase::kCleanupSource;
    if (!source_profile_) {
      FinishCommitted();
      return;
    }
    auto* owner =
        organization::OrganizationProfileServiceFactory::GetForProfileIfExists(
            source_profile_.get());
    auto* model = owner ? owner->model() : nullptr;
    if (!owner || !model || model->blocked() || !model->snapshot().spaces.contains(source_id_)) {
      FinishCommitted();
      return;
    }
    const size_t space_count = model->snapshot().spaces.size();
    if (space_count == 1 && organization::IsIsolatedGroup(source_group_)) {
      // Sole Space in an isolated group: release our keep-alive first, then delete profile.
      source_keep_alive_.reset();
      if (auto* manager = g_browser_process ? g_browser_process->profile_manager() : nullptr) {
        manager->GetDeleteProfileHelper().MaybeScheduleProfileForDeletion(
            organization::GroupPath(source_group_), base::DoNothing(),
            ProfileMetrics::DELETE_PROFILE_USER_MANAGER);
      }
      FinishCommitted();
      return;
    }
    source_retire_ = (space_count == 1);
    if (!source_retire_) {
      // Capture live WebContents belonging solely to the evicted Space before eviction.
      evicted_contents_.clear();
      ForEachCurrentBrowserWindowInterfaceOrderedByActivation(
          [&](BrowserWindowInterface* each) {
            if (each->GetProfile() != source_profile_.get() ||
                each->GetType() != BrowserWindowInterface::TYPE_NORMAL)
              return true;
            auto* window = AuxOrganizationWindowController::FromBrowser(each);
            if (!window) return true;
            for (const auto& logical_id : source_logical_ids_) {
              if (auto* tab = window->LiveTabForLogicalId(logical_id);
                  tab && tab->GetContents()) {
                evicted_contents_.push_back(tab->GetContents()->GetWeakPtr());
              }
            }
            return true;
          });
    }
    RunSourceCleanupCommand();
  }

  void RunSourceCleanupCommand() {
    phase_ = Phase::kCleanupSource;
    if (!source_profile_) {
      FinishCommitted();
      return;
    }
    auto* owner =
        organization::OrganizationProfileServiceFactory::GetForProfileIfExists(
            source_profile_.get());
    auto* model = owner ? owner->model() : nullptr;
    if (!owner || !model || model->blocked() || !model->snapshot().spaces.contains(source_id_)) {
      FinishCommitted();
      return;
    }
    if (model->pending()) {
      org_sub_ = model->ObserveSettled(Retrier());
      StartPhaseTimeout("Timed out waiting to clean up source Space");
      return;
    }
    ClearWaits();
    organization::Command cmd;
    cmd.action = source_retire_ ? organization::Action::kRetireSpace
                                : organization::Action::kEvictSpace;
    cmd.id = source_id_;
    organization::Context context{model->snapshot().profile_id, owner->owner_generation(),
                                  model->snapshot().revision,
                                  base::Uuid::GenerateRandomV4().AsLowercaseString()};
    model->Execute(std::move(context), std::move(cmd),
                   base::BindOnce(&SpaceSignInMover::OnSourceCleanedUp, weak_.GetWeakPtr()));
  }

  void OnSourceCleanedUp(organization::CommitResult result) {
    if (source_profile_ &&
        (result.error == organization::Error::kNone ||
         result.error == organization::Error::kReplay)) {
      aux_theme::SaveTokens(source_profile_.get(), source_id_, std::nullopt);
      RemoveMovedSpaceBookmarks(*source_profile_, source_id_,
                                source_retire_ ? std::string() : surviving_space_id_);
      if (source_retire_) {
        ForEachCurrentBrowserWindowInterfaceOrderedByActivation(
            [&](BrowserWindowInterface* each) {
              if (each->GetProfile() != source_profile_.get() ||
                  each->GetType() != BrowserWindowInterface::TYPE_NORMAL)
                return true;
              auto* model = each->GetTabStripModel();
              if (!model) return true;
              chrome::AddTabAt(each, GURL(), -1, true);
              for (int i = model->count() - 1; i >= 0; --i) {
                if (i != model->active_index())
                  model->CloseWebContentsAt(i, TabCloseTypes::CLOSE_NONE);
              }
              return true;
            });
      } else if (!evicted_contents_.empty()) {
        std::set<content::WebContents*> doomed;
        for (const auto& weak_wc : evicted_contents_) {
          if (weak_wc) doomed.insert(weak_wc.get());
        }
        ForEachCurrentBrowserWindowInterfaceOrderedByActivation(
            [&](BrowserWindowInterface* each) {
              if (each->GetProfile() != source_profile_.get() ||
                  each->GetType() != BrowserWindowInterface::TYPE_NORMAL)
                return true;
              auto* model = each->GetTabStripModel();
              if (!model) return true;
              std::vector<int> indices;
              for (int i = 0; i < model->count(); ++i) {
                if (doomed.contains(model->GetWebContentsAt(i)))
                  indices.push_back(i);
              }
              if (indices.empty()) return true;
              if (static_cast<int>(indices.size()) >= model->count()) {
                chrome::AddTabAt(each, GURL(), -1, true);
              }
              // Re-scan descending by pointer so newly added tab shifts never misclose.
              for (int i = model->count() - 1; i >= 0; --i) {
                if (doomed.contains(model->GetWebContentsAt(i)))
                  model->CloseWebContentsAt(i, TabCloseTypes::CLOSE_NONE);
              }
              return true;
            });
      }
    }
    FinishCommitted();
  }

  void FinishCommitted() {
    ClearWaits();
    daemon_feed_.reset();
    source_keep_alive_.reset();
    target_keep_alive_.reset();
    if (target_browser_) {
      if (!extensions_to_install_.empty()) {
        Profile* target = target_profile_ ? target_profile_.get()
                                          : target_browser_->GetProfile();
        if (target) {
          aux_import::InstallChromiumExtensions(target, extensions_to_install_);
        }
      }
      const std::u16string space_name = base::UTF8ToUTF16(name_);
      ShowMoveToast(
          target_browser_.get(),
          fresh_ ? l10n_util::GetStringFUTF16(IDS_AUX_MOVE_SPACE_SEPARATED_TOAST, space_name)
                 : l10n_util::GetStringFUTF16(IDS_AUX_MOVE_SPACE_SHARED_TOAST, space_name,
                                              target_group_name_));
    }
    Finish({true, new_space_id_, {}});
  }

  void FailPreCommit(std::string error) {
    ClearWaits();
    if (!has_done_ && !error.empty()) {
      auto* anchor_browser = target_browser_ ? target_browser_.get() : browser_.get();
      if (auto* view = anchor_browser ? BrowserView::GetBrowserViewForBrowser(anchor_browser)
                                      : nullptr) {
        constrained_window::ShowBrowserModal(
            ui::DialogModel::Builder()
                .SetTitle(base::UTF8ToUTF16(error))
                .AddOkButton(base::DoNothing())
                .Build(),
            view->GetNativeWindow());
      }
    }
    Finish({false, {}, std::move(error)});
  }

  void Finish(MoveSpaceSignInsResult result) {
    ClearWaits();
    extension_boxes_.clear();
    daemon_feed_.reset();
    source_keep_alive_.reset();
    target_keep_alive_.reset();
    auto done = std::move(done_);
    delete this;
    if (done) std::move(done).Run(std::move(result));
  }

  enum class Phase {
    kWaitSource,
    kConfirm,
    kWaitTarget,
    kCommitTarget,
    kRemapDaemon,
    kCleanupSource,
  };

  Phase phase_ = Phase::kWaitSource;
  base::WeakPtr<BrowserWindowInterface> browser_;
  base::WeakPtr<BrowserWindowInterface> target_browser_;
  base::WeakPtr<Profile> source_profile_;
  base::WeakPtr<Profile> target_profile_;
  std::unique_ptr<ScopedProfileKeepAlive> source_keep_alive_;
  std::unique_ptr<ScopedProfileKeepAlive> target_keep_alive_;

  const std::string source_group_;
  const std::string source_id_;
  std::string target_group_;
  std::u16string target_group_name_;
  const bool fresh_;
  const bool has_done_;
  MoveSpaceSignInsCallback done_;

  bool confirmed_ = false;
  bool target_had_no_spaces_ = false;
  bool source_retire_ = false;
  struct ExtensionBox {
    std::string id;
    GURL update_url;
    raw_ptr<views::Checkbox> box = nullptr;
  };
  std::vector<ExtensionBox> extension_boxes_;
  base::ListValue extensions_to_install_;

  std::string old_profile_id_;
  std::string name_;
  std::string icon_;
  std::optional<base::DictValue> theme_;
  size_t directory_index_ = 0;
  CopiedSpaceEntries copied_;
  BookmarkSnapshot bookmarks_;
  std::vector<std::string> source_logical_ids_;
  std::string surviving_space_id_;
  std::vector<base::WeakPtr<content::WebContents>> evicted_contents_;

  base::FilePath target_path_;
  std::string new_space_id_;
  std::vector<Batch> batches_;
  size_t next_batch_ = 0;

  std::unique_ptr<AuxNativeTaskFeed> daemon_feed_;
  int daemon_attempts_ = 0;
  bool daemon_rpc_sent_ = false;

  base::CallbackListSubscription org_sub_;
  base::ScopedObservation<bookmarks::BookmarkModel, bookmarks::BookmarkModelObserver>
      bookmark_obs_{this};
  base::OneShotTimer timeout_;
  base::WeakPtrFactory<SpaceSignInMover> weak_{this};
};
}  // namespace

void MoveAuxSpaceSignIns(BrowserWindowInterface& browser,
                         const std::string& group,
                         const std::string& id,
                         const std::string& target_group,
                         MoveSpaceSignInsCallback done) {
  auto fail = [&](std::string error) {
    if (done) std::move(done).Run({false, {}, std::move(error)});
  };
  if (g_move_in_flight) return fail("A Space sign-in change is already in progress");
  if (group.empty() || id.empty()) return fail("Invalid Space");
  if (!target_group.empty() && target_group == group)
    return fail("Space is already in that sign-in group");
  const auto directory = organization::ReadSpaceDirectory();
  const auto at = std::ranges::find_if(directory, [&](const organization::DirectorySpace& s) {
    return s.group == group && s.id == id;
  });
  if (at == directory.end()) return fail("Space not found");
  const auto peers = organization::GroupPeers(directory, *at);
  if (target_group.empty() && peers.empty())
    return fail("This Space already has separate sign-ins");
  std::u16string target_group_name;
  if (!target_group.empty()) {
    const auto target_it = std::ranges::find(directory, target_group,
                                             &organization::DirectorySpace::group);
    if (target_it == directory.end()) return fail("Target Space group not found");
    target_group_name = base::UTF8ToUTF16(target_it->name);
  }
  (new SpaceSignInMover(browser.GetWeakPtr(), group, id, target_group,
                        std::move(target_group_name), std::move(done)))
      ->Start();
}

namespace {
// Create a Space with tabs across the top. The panel is the sidebar's own; with
// no sidebar showing it opens in a pane of its own under the strip's trailing
// end, where the Space button is. (It used to be put into the hidden sidebar,
// so New Space did nothing, and the sidebar came back showing it.)
constexpr int kCreatePaneWidth = 300;
constexpr int kCreatePaneMinHeight = 320;
constexpr int kCreatePaneMaxHeight = 560;

class SpaceCreatePane final : public AuxMenuBubble {
 public:
  SpaceCreatePane(BrowserWindowInterface& browser, views::View* anchor, int height)
      : AuxMenuBubble(anchor, views::BubbleBorder::TOP_RIGHT) {
    SetButtons(static_cast<int>(ui::mojom::DialogButton::kNone));
    SetShowCloseButton(false);
    set_margins(gfx::Insets());
    // The icon and color pickers open from inside it and take the focus; it
    // closes by Create, Cancel or Escape, as the sidebar's panel does.
    set_close_on_deactivate(false);
    auto host = std::make_unique<views::View>();
    host->SetLayoutManager(std::make_unique<views::FillLayout>());
    // The panel fills what it is given and scrolls its form inside that.
    host->SetPreferredSize(gfx::Size(kCreatePaneWidth, height));
    panel_ = host->AddChildView(std::make_unique<AuxSpaceCreateView>(
        browser, base::BindOnce(&SpaceCreatePane::Done, weak_.GetWeakPtr())));
    SetContentsView(std::move(host));
  }
  void FocusName() { panel_->FocusName(); }

 private:
  void Done() {
    if (auto* widget = GetWidget()) widget->Close();
  }
  raw_ptr<AuxSpaceCreateView> panel_ = nullptr;
  base::WeakPtrFactory<SpaceCreatePane> weak_{this};
};

void ShowSpaceCreatePane(BrowserWindowInterface& browser, BrowserView& view) {
  // One per window: asking again brings the open one forward.
  static base::NoDestructor<std::map<BrowserWindowInterface*, base::WeakPtr<views::Widget>>> open;
  std::erase_if(*open, [](const auto& entry) { return !entry.second; });
  if (const auto found = open->find(&browser); found != open->end()) {
    found->second->Activate();
    return;
  }
  if (!view.top_container() || !view.GetWidget() ||
      !AuxOrganizationWindowController::FromBrowser(&browser))
    return;
  auto pane = std::make_unique<SpaceCreatePane>(
      browser, view.top_container(),
      std::clamp(view.height() - 96, kCreatePaneMinHeight, kCreatePaneMaxHeight));
  SpaceCreatePane* const shown = pane.get();
  auto* widget = CreateAuxBubble(std::move(pane));
  (*open)[&browser] = widget->GetWeakPtr();
  widget->Show();
  shown->FocusName();
}
}  // namespace

void ShowAuxSpaceCreation(BrowserWindowInterface& browser) {
  auto* view = BrowserView::GetBrowserViewForBrowser(&browser);
  if (!view) return;
  if (const auto* layout = tabs::VerticalTabStripStateController::From(&browser);
      layout && !layout->ShouldDisplayVerticalTabs()) {
    ShowSpaceCreatePane(browser, *view);
    return;
  }
  if (view->vertical_tab_strip_region_view())
    view->vertical_tab_strip_region_view()->ShowAuxSpaceCreation();
}

AuxSpaceMenu::AuxSpaceMenu(BrowserWindowInterface& browser, views::View& anchor,
                           std::string id)
    : browser_(browser.GetWeakPtr()), id_(std::move(id)) {
  anchor_.SetView(&anchor);
}

void AuxSpaceMenu::AppendTo(ui::SimpleMenuModel& model) {
  if (!browser_) return;
  model.AddItem(kNewSpace, l10n_util::GetStringUTF16(IDS_AUX_NEW_SPACE_ELLIPSIS));
  model.AddSeparator(ui::NORMAL_SEPARATOR);
  model.AddItem(kTheme, l10n_util::GetStringUTF16(IDS_AUX_SPACE_EDIT_THEME));
  model.AddItem(kIcon, l10n_util::GetStringUTF16(IDS_AUX_SPACE_CHANGE_ICON));
  model.AddItem(kRename, l10n_util::GetStringUTF16(IDS_AUX_SPACE_RENAME));
  // Whether it syncs, and its export to a file, are in Settings › Spaces.
  model.AddItem(kSyncAndExport, l10n_util::GetStringUTF16(IDS_AUX_SPACE_SYNC_AND_EXPORT));
  // The footer's order is the directory's, across every group.
  const auto directory = organization::ReadSpaceDirectory();
  const auto at = std::ranges::find(directory, id_, &organization::DirectorySpace::id);
  // Sharing as a link (Shared Collections): never from a private window.
  if (const auto* shared = AuxSharedCollections::For(browser_->GetProfile());
      shared && at != directory.end()) {
    using Kind = AuxSharedCollections::Kind;
    model.AddSeparator(ui::NORMAL_SEPARATOR);
    for (const auto command : shared->CommandsFor(Kind::kSpace, id_))
      model.AddItem(kShare + static_cast<int>(command),
                     l10n_util::GetStringUTF16(AuxSharedCollections::LabelFor(command, Kind::kSpace)));
  }
  if (at != directory.end() && directory.size() > 1) {
    const bool rtl = base::i18n::IsRTL();
    model.AddSeparator(ui::NORMAL_SEPARATOR);
    if (rtl ? at + 1 != directory.end() : at != directory.begin())
      model.AddItem(kMoveLeft, l10n_util::GetStringUTF16(IDS_AUX_SPACE_MOVE_LEFT));
    if (rtl ? at != directory.begin() : at + 1 != directory.end())
      model.AddItem(kMoveRight, l10n_util::GetStringUTF16(IDS_AUX_SPACE_MOVE_RIGHT));
  }
  // Sign-in isolation actions: separate sign-ins (when sharing) and/or share
  // with another existing data group.
  if (at != directory.end()) {
    const bool shares_sign_ins = !organization::GroupPeers(directory, *at).empty();
    for (const auto& space : directory) {
      if (space.group == at->group ||
          std::ranges::contains(share_sign_ins_groups_, space.group))
        continue;
      share_sign_ins_model_.AddItem(
          kShareSignInsFirst + static_cast<int>(share_sign_ins_groups_.size()),
          base::UTF8ToUTF16(space.name));
      share_sign_ins_groups_.push_back(space.group);
    }
    if (shares_sign_ins || !share_sign_ins_groups_.empty()) {
      model.AddSeparator(ui::NORMAL_SEPARATOR);
      if (shares_sign_ins) {
        model.AddItem(kUseSeparateSignIns,
                       l10n_util::GetStringUTF16(IDS_AUX_SPACE_USE_SEPARATE_SIGN_INS));
      }
      if (!share_sign_ins_groups_.empty()) {
        model.AddSubMenu(kShareSignIns, l10n_util::GetStringUTF16(IDS_AUX_SPACE_SHARE_SIGN_INS_WITH),
                          &share_sign_ins_model_);
      }
    }
  }
  // Other groups can also receive a copy of this Space.
  for (const auto& space : directory) {
    if (at == directory.end() || space.group == at->group ||
        std::ranges::contains(duplicate_groups_, space.group)) continue;
    duplicate_model_.AddItem(kDuplicateFirst + static_cast<int>(duplicate_groups_.size()),
        l10n_util::GetStringFUTF16(IDS_AUX_SPACE_DATA_SHARED, base::UTF8ToUTF16(space.name)));
    duplicate_groups_.push_back(space.group);
  }
  if (!duplicate_groups_.empty())
    model.AddSubMenu(kDuplicate, l10n_util::GetStringUTF16(IDS_AUX_SPACE_DUPLICATE_INTO), &duplicate_model_);
  // Any Space but the only one: its tabs move within its group, or close with
  // the group's last Space.
  if (at != directory.end() && directory.size() > 1) {
    model.AddSeparator(ui::NORMAL_SEPARATOR);
    model.AddItem(kDelete, l10n_util::GetStringUTF16(IDS_AUX_SPACE_DELETE));
  }
}
AuxSpaceMenu::~AuxSpaceMenu() = default;

void AuxSpaceMenu::RunAt(const gfx::Point& point, ui::mojom::MenuSourceType source) {
  auto* anchor = anchor_.view();
  if (!anchor || !anchor->GetWidget()) return;
  if (!model_.GetItemCount()) AppendTo(model_);
  runner_ = std::make_unique<ActionMenu>(&model_);
  runner_->Run(anchor->GetWidget(), gfx::Rect(point, gfx::Size()), source);
}

bool AuxSpaceMenu::Owns(int command) {
  return command >= kTheme && command < kCommandEnd;
}

// The keys Settings › Shortcuts gives the same commands for the active Space.
bool AuxSpaceMenu::GetAcceleratorForCommandId(int command, ui::Accelerator* accelerator) const {
  const auto* window = browser_ ? AuxOrganizationWindowController::FromBrowser(browser_.get())
                                : nullptr;
  const auto* view = browser_ ? BrowserView::GetBrowserViewForBrowser(browser_.get()) : nullptr;
  if (!view || !window) return false;
  if (command == kNewSpace) return view->GetAcceleratorForCommandId(kAuxNewSpace, accelerator);
  return command == kTheme && window->ActiveSpaceId() == id_ &&
         view->GetAcceleratorForCommandId(kAuxEditSpaceTheme, accelerator);
}

void AuxSpaceMenu::ExecuteCommand(int command, int) {
  auto* anchor = anchor_.view();
  if (!browser_ || !anchor) return;
  if (command >= kDuplicateFirst) {
    const size_t idx = static_cast<size_t>(command - kDuplicateFirst);
    if (idx < duplicate_groups_.size())
      DuplicateAuxSpace(*browser_, id_, duplicate_groups_[idx]);
    return;
  }
  if (command >= kShareSignInsFirst) {
    const size_t idx = static_cast<size_t>(command - kShareSignInsFirst);
    if (idx < share_sign_ins_groups_.size()) {
      const std::string current_group = organization::GroupOf(
          browser_->GetProfile()->GetOriginalProfile()->GetPath());
      MoveAuxSpaceSignIns(*browser_, current_group, id_, share_sign_ins_groups_[idx]);
    }
    return;
  }
  if (command == kUseSeparateSignIns) {
    const std::string current_group = organization::GroupOf(
        browser_->GetProfile()->GetOriginalProfile()->GetPath());
    MoveAuxSpaceSignIns(*browser_, current_group, id_, std::string());
    return;
  }
  if (command == kMoveLeft || command == kMoveRight) {
    // Re-read: the order may have changed while the menu was open.
    const auto directory = organization::ReadSpaceDirectory();
    const auto at = std::ranges::find(directory, id_, &organization::DirectorySpace::id);
    if (at == directory.end()) return;
    const size_t index = at - directory.begin();
    const bool move_earlier = (command == kMoveLeft) != base::i18n::IsRTL();
    if (move_earlier ? index > 0 : index + 1 < directory.size())
      organization::MoveDirectorySpace(at->group, id_, move_earlier ? index - 1 : index + 1);
    return;
  }
  switch (command) {
    case kTheme: EditAuxSpaceTheme(*browser_, *anchor, id_); break;
    case kIcon: ChangeAuxSpaceIcon(*browser_, *anchor, id_); break;
    case kRename: RenameAuxSpace(*browser_, *anchor, id_); break;
    case kSyncAndExport:
      OpenAccountRoute(*browser_, "/settings/spaces?space=" + base::EscapeQueryParamValue(id_, true));
      break;
    case kNewSpace: ShowAuxSpaceCreation(*browser_); break;
    case kDelete: DeleteAuxSpace(*browser_, id_); break;
    case kShare: case kCopyShareLink: case kStopSharing: case kStopFollowing:
      if (auto* shared = AuxSharedCollections::For(browser_->GetProfile()))
        shared->Run(*browser_, static_cast<AuxSharedCollections::Command>(command - kShare),
                    AuxSharedCollections::Kind::kSpace, id_, anchor, views::BubbleBorder::LEFT_TOP);
      break;
  }
}
bool OpenSpace(BrowserWindowInterface& browser, const std::string& group, const std::string& id) {
  return OpenSpace(browser, group, id, {});
}
bool OpenSpace(BrowserWindowInterface& browser, const std::string& group, const std::string& id,
               base::OnceCallback<void(BrowserWindowInterface*)> opened) {
  if (group.empty() || id.empty()) {
    if (opened) std::move(opened).Run(nullptr);
    return false;
  }
  if (organization::GroupOf(browser.GetProfile()->GetOriginalProfile()->GetPath()) == group) {
    // Selecting a Space can close or rebind the window before it returns.
    const auto weak = browser.GetWeakPtr();
    auto* window = AuxOrganizationWindowController::FromBrowser(&browser);
    const bool selected = window && window->SelectSpace(id);
    if (opened) std::move(opened).Run(selected && weak ? weak.get() : nullptr);
    return selected;
  }
  const auto target = organization::GroupPath(group);
  if (target.empty()) {
    if (opened) std::move(opened).Run(nullptr);
    return false;
  }
  // A Space in another data group: this window moves to that group's
  // profile, then opens the Space.
  ProfileSwitchRequest::Dispatch(browser.GetWeakPtr(), target, base::BindOnce(
      [](std::string id, base::OnceCallback<void(BrowserWindowInterface*)> opened,
         Browser* switched) {
        const auto weak = switched ? switched->GetWeakPtr() : nullptr;
        auto* window = switched ? AuxOrganizationWindowController::FromBrowser(switched) : nullptr;
        const bool selected = window && window->SelectSpace(id);
        if (opened) std::move(opened).Run(selected && weak ? weak.get() : nullptr);
      }, id, std::move(opened)));
  return true;
}
}  // namespace aux
