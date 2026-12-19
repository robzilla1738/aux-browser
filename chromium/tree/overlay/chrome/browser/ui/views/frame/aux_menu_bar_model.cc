// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_menu_bar_model.h"

#include <algorithm>
#include <utility>

#include "base/json/json_reader.h"
#include "base/strings/utf_string_conversions.h"
#include "base/values.h"

namespace aux {
namespace {
// Use the same section when drawing and updating. Older daemons put
// unread completions at the end of needsYou.
auto SectionFor(InboxStatus status) {
  if (status == InboxStatus::kWorking) return &MenuBarFeed::running;
  if (status == InboxStatus::kDone) return &MenuBarFeed::recent;
  return &MenuBarFeed::needs_you;
}

void ParseRows(const base::ListValue* rows, const std::u16string& untitled, MenuBarFeed& feed) {
  if (!rows) return;
  for (const auto& value : *rows) {
    const auto* row = value.GetIfDict();
    auto chat = row ? ParseChat(*row, untitled) : std::nullopt;
    // A row's `status` is its inbox status; one this build doesn't know is skipped.
    auto inbox = row ? ParseChatInbox(*row) : std::nullopt;
    if (!chat || !inbox) continue;
    MenuBarRow entry{.chat = std::move(*chat), .inbox = *inbox};
    if (const auto* project = row->FindString("projectId")) entry.project_id = *project;
    if (const auto* name = row->FindString("project")) entry.project = base::UTF8ToUTF16(*name);
    if (const auto* parent = row->FindString("parentId")) entry.parent_id = *parent;
    (feed.*SectionFor(inbox->status)).push_back(std::move(entry));
  }
}
}  // namespace

const MenuBarRow* SameAsk(const MenuBarFeed& feed, const MenuBarRow& shown) {
  const auto& rows = feed.*SectionFor(shown.inbox.status);
  const auto popover_id = [](const MenuBarRow& row) {
    return row.chat.popover ? row.chat.popover->id : std::string();
  };
  const auto same = std::ranges::find_if(rows, [&](const MenuBarRow& row) {
    return row.chat.id == shown.chat.id && popover_id(row) == popover_id(shown) &&
           row.chat.detail == shown.chat.detail;
  });
  return same == rows.end() ? nullptr : &*same;
}

std::optional<MenuBarFeed> ParseMenuBarFeed(std::string_view json,
                                            const std::u16string& untitled) {
  const auto value = base::JSONReader::ReadDict(json, base::JSON_PARSE_RFC);
  if (!value) return std::nullopt;
  const double revision = value->FindDouble("revision").value_or(-1);
  // JavaScript's safe integers.
  if (revision < 0 || revision > 9007199254740991.0 || revision != static_cast<int64_t>(revision))
    return std::nullopt;
  MenuBarFeed feed{.revision = static_cast<int64_t>(revision)};
  if (value->FindBool("unchanged").value_or(false)) {
    feed.unchanged = true;
    return feed;
  }
  ParseRows(value->FindList("needsYou"), untitled, feed);
  ParseRows(value->FindList("running"), untitled, feed);
  ParseRows(value->FindList("recent"), untitled, feed);
  if (const auto* menu = value->FindString("contextMenu"))
    feed.context_menu = *menu;
  feed.badge = std::max(0, value->FindInt("badge").value_or(0));
  return feed;
}
}  // namespace aux
