// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_MENU_BAR_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_MENU_BAR_H_

#include <map>
#include <memory>
#include <string>

#include "base/functional/callback.h"
#include "base/no_destructor.h"
#include "chrome/browser/ui/views/frame/aux_menu_bar_model.h"

namespace aux {
// Local State: whether Aux shows its item in the Mac menu bar. On by default;
// the item's own Hide entry turns it off, and Settings › General's "Show Aux in
// the menu bar" (auxBrowserPreferences.get/setMenuBarItemShown) either way.
inline constexpr char kMenuBarItemPref[] = "aux.menu_bar.shown";

// Aux's item in the Mac menu bar: the arch mark, with a count beside it while
// chats can't go on without the person, and a menu of what Needs you then what
// is Running, each row with its Project, its status and how long it has been
// so, ticking while the menu is open. An approval is answered in the row;
// Answer, Review and a click open the chat as the Library does. One item for
// the app, while any window reports a feed; the last withdrawal removes it.
class AuxMenuBarItem {
 public:
  // What a window that reports a feed does for the item.
  struct Actions {
    // Reads the feed again now: the menu opening, and every few seconds while
    // it stays open.
    base::RepeatingClosure refresh;
    // Opens chat `id` in the window, as the Library does, and brings it forward.
    base::RepeatingCallback<void(const std::string& id)> open;
    // Resolves the chat's popover with one of its actions (approve, deny).
    base::RepeatingCallback<void(const std::string& id, const std::string& popover,
                                 const std::string& action)>
        resolve;
    base::RepeatingCallback<void(const std::string&)> context_command;
    // Whether the window was the last one used, to open chats in.
    base::RepeatingCallback<bool()> frontmost;
  };

  static AuxMenuBarItem& Get();
  AuxMenuBarItem(const AuxMenuBarItem&) = delete;
  AuxMenuBarItem& operator=(const AuxMenuBarItem&) = delete;

  // `reporter` is a window's feed reader, standing for its latest feed of
  // `account`. Windows of one account read the same feed; the newest counts.
  void Report(const void* reporter, int account, MenuBarFeed feed, Actions actions);
  void Withdraw(const void* reporter);

  // Called by the menu (aux_menu_bar_mac.mm).
  void MenuOpened();
  void MenuClosed();
  // The menu's Hide entry: turns kMenuBarItemPref off, so every window
  // withdraws and the item goes until Settings turns it on again.
  void Hide();
  void ContextCommand(int account, const std::string& command);
  void Open(int account, const std::string& id);
  void Resolve(int account, const std::string& id, const std::string& popover,
               const std::string& action);

 private:
  friend class base::NoDestructor<AuxMenuBarItem>;
  struct Entry {
    int account = 0;
    MenuBarFeed feed;
    Actions actions;
  };
  struct Mac;
  AuxMenuBarItem();
  ~AuxMenuBarItem();
  // The reporter to act for `account`: its frontmost window, else any.
  const Entry* EntryFor(int account) const;
  void RefreshAll();
  void Publish();
  // While the menu is open: rows change in place or are withdrawn, never moved
  // or replaced, so a click lands on the chat that was under the pointer.
  void UpdateOpenMenu(const std::map<int, const MenuBarFeed*>& feeds);
  void StopTicking();
  // Each second while the menu is open: its times count, and every second
  // tick its feeds are read again.
  void Tick();

  std::map<const void*, Entry> entries_;
  bool menu_open_ = false;
  // Feeds changed while the menu was open: it is rebuilt once it closes.
  bool rebuild_on_close_ = false;
  int ticks_ = 0;
  // Holds the menu's NSTimer, scheduled in the common run loop modes so it
  // fires while the menu tracks (NSEventTrackingRunLoopMode).
  std::unique_ptr<Mac> mac_;
};
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_MENU_BAR_H_
