// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_MENU_BAR_MODEL_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_MENU_BAR_MODEL_H_

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "chrome/browser/ui/views/frame/aux_chats_model.h"

namespace aux {
// One chat in the Mac menu bar item's list (the daemon's
// /session/for-chrome/menu-bar, stores/recentSessions.mjs `menuBar`).
struct MenuBarRow {
  // Its id, title, what it waits for (`detail`) and the popover that answers
  // it, read as the chats feed reads them.
  Chat chat;
  ChatInbox inbox;
  std::string project_id;
  std::u16string project;
  // A sub-chat's parent; an approval or question from one shows too.
  std::string parent_id;
  bool operator==(const MenuBarRow&) const = default;
};
struct MenuBarFeed {
  int64_t revision = 0;
  // Nothing changed since the revision asked about; the lists are empty.
  bool unchanged = false;
  // What needs the person, most urgent then newest. Running and unread completions are newest first.
  std::vector<MenuBarRow> needs_you;
  std::vector<MenuBarRow> running;
  std::vector<MenuBarRow> recent;
  // How many can't go on without the person: approvals, questions, failures.
  int badge = 0;
  // Submenu supplied by the current account's observation helper.
  std::string context_menu;
  bool operator==(const MenuBarFeed&) const = default;
};
// While the menu is open its rows stay where they are drawn: the row in `feed`
// that is still `shown`'s chat asking the same thing (the same popover and the
// same detail), to update `shown` in place, or null when it no longer asks that
// there, and `shown` is withdrawn rather than given to another chat.
const MenuBarRow* SameAsk(const MenuBarFeed& feed, const MenuBarRow& shown);

// nullopt for anything but the daemon's answer, which always has a revision.
std::optional<MenuBarFeed> ParseMenuBarFeed(std::string_view json,
                                            const std::u16string& untitled);
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_MENU_BAR_MODEL_H_
