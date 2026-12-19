// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
// With kUseActionsForBrowserCommands on (the default), the actions updater
// supports only commands mapped to an ActionId. An Aux command dispatched
// through BrowserCommandController that isn't an Aux feature command needs a
// mapping, or its shortcut is dropped (⌃⌘A, Show Chats, was).

#include <array>
#include <set>
#include <utility>

#include "chrome/app/chrome_command_ids.h"
#include "chrome/browser/ui/actions/chrome_action_id.h"
#include "chrome/browser/ui/actions/command_id_to_action_id.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace {

TEST(AuxCommandActionIds, AuxControllerCommandsHaveActions) {
  constexpr std::array<std::pair<int, actions::ActionId>, 9> kExpected = {{
      {IDC_AUX_SHOW_CHATS, kActionAuxShowChats},
      {IDC_AUX_SHOW_LIBRARY, kActionAuxShowLibrary},
      {IDC_AUX_SHOW_SHARED, kActionAuxShowShared},
      {IDC_AUX_SHOW_ACCOUNT, kActionAuxShowAccount},
      {IDC_AUX_SMART_COPY, kActionAuxSmartCopy},
      {IDC_AUX_SMART_PASTE, kActionAuxSmartPaste},
      {IDC_AUX_OPEN_NEW_CHAT, kActionAuxOpenNewChat},
      {IDC_AUX_ASK, kActionAuxAsk},
      {IDC_AUX_SPLIT_STACKED, kActionAuxSplitStacked},
  }};

  const auto& map = chrome::GetCommandIdToActionIdMap();
  std::set<actions::ActionId> unique_actions;
  for (const auto& [command_id, action_id] : kExpected) {
    EXPECT_TRUE(map.contains(command_id))
        << "Missing CommandActionUpdater mapping for command " << command_id;
    EXPECT_EQ(chrome::GetActionIdForCommandId(command_id), action_id);
    unique_actions.insert(action_id);
  }
  EXPECT_EQ(unique_actions.size(), kExpected.size());
}

}  // namespace
