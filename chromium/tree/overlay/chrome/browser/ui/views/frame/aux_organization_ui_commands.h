// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_ORGANIZATION_UI_COMMANDS_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_ORGANIZATION_UI_COMMANDS_H_
#include <optional>
#include <string>
#include <vector>
#include "base/functional/callback.h"
#include "base/memory/weak_ptr.h"
#include "chrome/browser/aux/organization/organization_service.h"
#include "chrome/browser/aux/organization/space_directory.h"
#include "third_party/skia/include/core/SkColor.h"
class BrowserWindowInterface;
namespace views { class View; }
namespace aux {
std::optional<organization::Context> CaptureOrganizationContext(BrowserWindowInterface&);
// Runs `commands` as one change. A save already in flight (a tab title or
// activity write) is waited for first, so a person's action is not refused
// just because the sidebar was saving. Gives up with kBusy after a few seconds.
using SettledOrganizationOperation = base::OnceCallback<void(
    organization::OrganizationService&, organization::Context, organization::OrganizationService::Reply)>;
void RunWhenOrganizationSettles(base::WeakPtr<BrowserWindowInterface>,
    SettledOrganizationOperation, organization::OrganizationService::Reply);
void RunOrganizationCommands(base::WeakPtr<BrowserWindowInterface>,
    std::vector<organization::Command>, organization::OrganizationService::Reply);
// The same for Undo of `token`, the change the person last saw.
void RunOrganizationUndo(base::WeakPtr<BrowserWindowInterface>, std::string token,
    organization::OrganizationService::Reply);
// Move to Space, as every menu offers it: each Space the person has, in any
// data group, in the sidebar's order, with its menu label and, once its
// group's profile has loaded, its color. Never the Space entry `id` is in, nor
// a Space of this window's group that the window doesn't know yet.
struct SpaceMoveTarget {
  organization::DirectorySpace space;
  std::u16string label;
  std::optional<SkColor> color;
};
std::vector<SpaceMoveTarget> GetSpaceMoveTargets(BrowserWindowInterface&, const std::string& id);
// Moves `ids` and the other tabs of their splits to `target`. In this window's
// data group that is one change, pins staying pins, with Undo. Another group
// keeps its own sign-ins, so the entries are made there first and then close
// here. The window's status says how it went.
void MoveOrganizationEntriesToSpace(base::WeakPtr<BrowserWindowInterface>,
    std::vector<std::string> ids, organization::DirectorySpace target);
// Use the same native DialogModel pattern as Bookmark and Chat edit dialogs.
void ShowOrganizationNameDialog(views::View& anchor, std::u16string title,
    std::u16string name, std::optional<std::u16string> icon,
    base::OnceCallback<void(std::u16string, std::u16string)> accept);
std::u16string OrganizationErrorMessage(organization::Error error);
}  // namespace aux
#endif
