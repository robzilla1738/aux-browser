// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/actor/aux_actor_window.h"

#include <vector>

#include "base/functional/callback.h"
#include "chrome/browser/aux/organization/space_directory.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/ui/aux/page_identity.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "chrome/browser/ui/navigator/browser_navigator.h"
#include "chrome/browser/ui/navigator/browser_navigator_params.h"
#include "chrome/browser/ui/tabs/tab_group_features.h"
#include "chrome/browser/ui/tabs/tab_group_model.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "components/tab_groups/tab_group_color.h"
#include "components/tab_groups/tab_group_visual_data.h"
#include "components/tabs/public/tab_group.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/web_contents.h"
#include "ui/base/page_transition_types.h"
#include "ui/base/window_open_disposition.h"
#include "ui/gfx/geometry/size.h"
#include "url/gurl.h"
#include "url/url_constants.h"

namespace aux::actor {
namespace {

constexpr char16_t kAgentGroupTitle[] = u"Agent Tabs";

// The Space controller of a normal, non-incognito window that isn't closing,
// or null. Its tab list may still be catching up (IsProjectionReady).
AuxOrganizationWindowController* SpaceController(
    BrowserWindowInterface* window) {
  if (window->GetType() != BrowserWindowInterface::TYPE_NORMAL ||
      window->GetProfile()->IsOffTheRecord() ||
      window->GetTabStripModel()->closing_all()) {
    return nullptr;
  }
  return AuxOrganizationWindowController::FromBrowser(window);
}

std::optional<tab_groups::TabGroupId> FindAgentGroup(TabStripModel& strip) {
  if (!strip.SupportsTabGroups()) {
    return std::nullopt;
  }
  for (const tab_groups::TabGroupId& id : strip.group_model()->ListTabGroups()) {
    const TabGroup* group = strip.group_model()->GetTabGroup(id);
    if (group && group->GetTabGroupFeatures() &&
        group->GetTabGroupFeatures()->is_agent_group()) {
      return id;
    }
  }
  return std::nullopt;
}

// The Space createSurface means: `requested` from the directory, else
// `chat_space`, else none (the current Space). False when `requested` isn't
// in the directory.
bool ResolveSpace(const std::vector<organization::DirectorySpace>& directory,
                  const std::optional<std::string>& requested,
                  const std::optional<std::string>& chat_space,
                  const organization::DirectorySpace** space) {
  auto find_space = [&](const std::string& id)
      -> const organization::DirectorySpace* {
    for (const organization::DirectorySpace& candidate : directory) {
      if (candidate.id == id) {
        return &candidate;
      }
    }
    return nullptr;
  };
  *space = nullptr;
  if (requested) {
    *space = find_space(*requested);
    return *space != nullptr;
  }
  if (chat_space) {
    *space = find_space(*chat_space);
  }
  return true;
}

}  // namespace

bool WindowShowsSpace(BrowserWindowInterface* window, const std::string& space) {
  auto* controller = window ? SpaceController(window) : nullptr;
  return controller && controller->ActiveSpaceId() == space &&
         controller->IsProjectionReady();
}

std::optional<SpaceWindow> FindSpaceWindow(
    const std::optional<std::string>& requested,
    const std::optional<std::string>& chat_space) {
  const std::vector<organization::DirectorySpace> directory =
      organization::ReadSpaceDirectory();
  const organization::DirectorySpace* space = nullptr;
  if (!ResolveSpace(directory, requested, chat_space, &space)) {
    return std::nullopt;
  }

  SpaceWindow result;
  if (!space) {
    // The current Space: whatever the most recently active window shows,
    // waited for if its tab list is catching up.
    ForEachCurrentBrowserWindowInterfaceOrderedByActivation(
        [&](BrowserWindowInterface* window) {
          AuxOrganizationWindowController* controller = SpaceController(window);
          if (!controller || controller->ActiveSpaceId().empty()) {
            return true;
          }
          result.space_id = controller->ActiveSpaceId();
          if (controller->IsProjectionReady()) {
            result.window = window;
          } else {
            result.catching_up = window;
          }
          return false;
        });
    return result;
  }

  result.space_id = space->id;
  const base::FilePath profile_path = organization::GroupPath(space->group);
  ForEachCurrentBrowserWindowInterfaceOrderedByActivation(
      [&](BrowserWindowInterface* window) {
        AuxOrganizationWindowController* controller = SpaceController(window);
        if (!controller || window->GetProfile()->GetPath() != profile_path ||
            controller->ActiveSpaceId() != space->id) {
          return true;
        }
        if (controller->IsProjectionReady()) {
          result.window = window;
          return false;
        }
        if (!result.catching_up) {
          result.catching_up = window;
        }
        return true;
      });
  if (result.window) {
    result.catching_up = nullptr;
  }
  return result;
}

std::optional<SpaceProfile> FindSpaceProfile(
    const std::optional<std::string>& requested,
    const std::optional<std::string>& chat_space) {
  const std::vector<organization::DirectorySpace> directory =
      organization::ReadSpaceDirectory();
  const organization::DirectorySpace* space = nullptr;
  if (!ResolveSpace(directory, requested, chat_space, &space)) {
    return std::nullopt;
  }

  SpaceProfile result;
  if (!space) {
    // The current Space, and the profile of the window that shows it.
    ForEachCurrentBrowserWindowInterfaceOrderedByActivation(
        [&](BrowserWindowInterface* window) {
          AuxOrganizationWindowController* controller = SpaceController(window);
          if (!controller || controller->ActiveSpaceId().empty()) {
            return true;
          }
          result.space_id = controller->ActiveSpaceId();
          result.profile = window->GetProfile();
          return false;
        });
    return result;
  }

  result.space_id = space->id;
  ProfileManager* profiles = g_browser_process->profile_manager();
  Profile* profile = profiles ? profiles->GetProfileByPath(
                                    organization::GroupPath(space->group))
                              : nullptr;
  if (profile && !profile->IsOffTheRecord()) {
    result.profile = profile;
  }
  return result;
}

content::WebContents* InsertAgentTab(BrowserWindowInterface* window,
                                     std::unique_ptr<content::WebContents> page) {
  TabStripModel* strip = window->GetTabStripModel();
  const std::optional<tab_groups::TabGroupId> group = FindAgentGroup(*strip);
  // Strip observers run during insertion. Establish ownership and the independent
  // audio mute before they can adopt, select or apply group mute to this page.
  PageIdentity::MarkRuntimeOwned(window->GetProfile(), page.get());
  page->SetAudioMuted(true);
  // The page is inserted as it is: a popup keeps the navigation it started.
  NavigateParams params(window, GURL(url::kAboutBlankURL),
                        ui::PAGE_TRANSITION_AUTO_TOPLEVEL);
  params.contents_to_insert = std::move(page);
  params.disposition = WindowOpenDisposition::kNewBackgroundTab;
  params.window_action = NavigateParams::WindowAction::kNoAction;
  params.group = group;
  Navigate(&params);
  content::WebContents* contents = params.navigated_or_inserted_contents;
  const int index = contents ? strip->GetIndexOfWebContents(contents)
                             : TabStripModel::kNoTab;
  if (index == TabStripModel::kNoTab) {
    return nullptr;
  }
  // The session IDs now exist, so persist the ownership set before insertion.
  PageIdentity::MarkRuntimeOwned(window->GetProfile(), contents);
  if (!group && strip->SupportsTabGroups()) {
    const tab_groups::TabGroupId created = strip->AddToNewGroup({index});
    strip->ChangeTabGroupVisuals(
        created, tab_groups::TabGroupVisualData(
                     kAgentGroupTitle, tab_groups::TabGroupColorId::kGrey,
                     /*is_collapsed=*/true));
    strip->SetGroupIsAgent(created, true);
  }
  return contents;
}

content::WebContents* CreateAgentTab(
    BrowserWindowInterface* window,
    const GURL& url,
    base::OnceCallback<void(content::WebContents*)> attach) {
  content::WebContents::CreateParams create(window->GetProfile());
  create.initially_hidden = false;
  gfx::Size initial_size;
  if (content::WebContents* active =
          window->GetTabStripModel()->GetActiveWebContents()) {
    initial_size = active->GetContainerBounds().size();
  }
  if (initial_size.IsEmpty()) {
    initial_size = gfx::Size(1280, 800);
  }
  auto page = content::WebContents::Create(create);
  page->Resize(gfx::Rect(initial_size));
  std::move(attach).Run(page.get());
  content::WebContents* contents = InsertAgentTab(window, std::move(page));
  if (contents && !url.IsAboutBlank()) {
    content::NavigationController::LoadURLParams load(url);
    load.transition_type = ui::PAGE_TRANSITION_AUTO_TOPLEVEL;
    contents->GetController().LoadURLWithParams(load);
  }
  return contents;
}

}  // namespace aux::actor
