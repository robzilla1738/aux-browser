// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_import/space_sources.h"

#include <compression.h>

#include "base/json/json_reader.h"
#include "base/numerics/byte_conversions.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace aux_import {
namespace {
// A made-up Zen sidebar: two workspaces, essentials, a nested folder with a
// split view in it, an empty folder, a renamed pin and the tabs Zen skips.
constexpr char kSidebar[] = R"({
  "spaces": [
    {"uuid": "w2", "name": "Work", "position": 2000,
     "icon": "chrome://browser/skin/zen-icons/selectable/briefcase.svg",
     "theme": {"type": "gradient", "gradientColors": [
       {"c": [10, 20, 30], "isPrimary": false},
       {"c": "#ABCDEF", "isCustom": true, "isPrimary": true},
       {"c": [10, 20, 30]}]}},
    {"uuid": "w1", "name": "Home", "position": 1000, "icon": "🏡"}
  ],
  "folders": [
    {"id": "f1", "name": "Docs", "pinned": true, "workspaceId": "w2",
     "userIcon": "chrome://browser/skin/zen-icons/selectable/book.svg"},
    {"id": "f2", "name": "Inner", "pinned": true, "parentId": "f1",
     "workspaceId": "w2"},
    {"id": "s1", "splitViewGroup": true, "parentId": "f1", "workspaceId": "w2"},
    {"id": "f3", "name": "Later", "pinned": true, "workspaceId": "w2",
     "prevSiblingInfo": {"type": "tab", "id": "t-renamed"}}
  ],
  "groups": [{"id": "g1", "name": "Reading", "color": "blue"}],
  "tabs": [
    {"zenSyncId": "t-essential", "pinned": true, "zenEssential": true,
     "zenWorkspace": "w1", "index": 1,
     "entries": [{"url": "https://mail.example/", "title": "Mail"}]},
    {"zenSyncId": "t-home", "pinned": true, "zenWorkspace": "w1", "index": 2,
     "entries": [{"url": "https://a.example/", "title": "A"},
                 {"url": "https://a.example/next", "title": "A next"}],
     "_zenPinnedInitialState": {"entry": {"url": "https://a.example/", "title": "A"}}},
    {"zenSyncId": "t-renamed", "pinned": true, "zenWorkspace": "w2", "index": 1,
     "zenStaticLabel": "My board",
     "entries": [{"url": "https://board.example/", "title": "Board"}]},
    {"zenSyncId": "t-docs", "pinned": true, "zenWorkspace": "w2", "groupId": "f1",
     "index": 1, "entries": [{"url": "https://docs.example/", "title": "Docs"}]},
    {"zenSyncId": "t-inner", "pinned": true, "zenWorkspace": "w2", "groupId": "f2",
     "index": 1, "entries": [{"url": "https://inner.example/", "title": "Inner"}]},
    {"zenSyncId": "t-split", "pinned": true, "zenWorkspace": "w2", "groupId": "s1",
     "index": 1, "entries": [{"url": "https://split.example/", "title": "Split"}]},
    {"zenSyncId": "t-glance", "pinned": true, "zenWorkspace": "w2", "zenIsGlance": true,
     "index": 1, "entries": [{"url": "https://glance.example/"}]},
    {"zenSyncId": "t-empty", "zenWorkspace": "w2", "zenIsEmpty": true, "index": 1,
     "entries": [{"url": "about:blank"}]},
    {"zenSyncId": "t-about", "pinned": true, "zenWorkspace": "w2", "index": 1,
     "entries": [{"url": "about:preferences"}]},
    {"zenSyncId": "t-open", "zenWorkspace": "w1", "groupId": "g1", "index": 1,
     "entries": [{"url": "https://news.example/", "title": "News"}]},
    {"zenSyncId": "t-lost", "zenWorkspace": "gone", "index": 1,
     "entries": [{"url": "https://lost.example/", "title": "Lost"}]}
  ]
})";

base::DictValue Parse(std::string_view json) {
  auto value = base::JSONReader::ReadDict(json, base::JSON_PARSE_RFC);
  EXPECT_TRUE(value);
  return value ? std::move(*value) : base::DictValue();
}

TEST(AuxZenSpacesTest, MapsWorkspacesPinsFoldersAndOpenTabs) {
  const auto spaces = ZenSpaces(Parse(kSidebar), /*open_tabs=*/true);
  EXPECT_EQ(spaces, Parse(R"({
    "spaces": [
      {"title": "Home", "icon": "🏡",
       "entries": [{"title": "A", "url": "https://a.example/"}],
       "tabs": [{"title": "Reading", "children": [
                   {"title": "News", "url": "https://news.example/"}]},
                {"title": "Lost", "url": "https://lost.example/"}]},
      {"title": "Work", "icon": "glyph:work", "colors": ["#ABCDEF", "#0A141E"],
       "entries": [
         {"title": "My board", "url": "https://board.example/", "renamed": true},
         {"title": "Later", "children": []},
         {"title": "Docs", "icon": "glyph:book", "children": [
           {"title": "Docs", "url": "https://docs.example/"},
           {"title": "Inner", "children": [
             {"title": "Inner", "url": "https://inner.example/"}]},
           {"title": "Split", "url": "https://split.example/"}]}],
       "tabs": []}
    ],
    "pins": [{"title": "Mail", "url": "https://mail.example/"}]
  })"));
}

TEST(AuxZenSpacesTest, LeavesOpenTabsOutUnlessAsked) {
  const auto spaces = ZenSpaces(Parse(kSidebar), /*open_tabs=*/false);
  for (const auto& space : *spaces.FindList("spaces")) {
    EXPECT_FALSE(space.GetDict().contains("tabs"));
  }
}

TEST(AuxZenSpacesTest, NoWorkspacesIsNothing) {
  EXPECT_TRUE(ZenSpaces(Parse(R"({"tabs": []})"), true).empty());
}

TEST(AuxZenSpacesTest, FolderCyclesEnd) {
  const auto spaces = ZenSpaces(Parse(R"({
    "spaces": [{"uuid": "w", "name": "W"}],
    "folders": [{"id": "a", "name": "A", "parentId": "b", "workspaceId": "w"},
                {"id": "b", "name": "B", "parentId": "a", "workspaceId": "w"}],
    "tabs": [{"pinned": true, "zenWorkspace": "w", "groupId": "a", "index": 1,
              "entries": [{"url": "https://x.example/", "title": "X"}]}]
  })"), false);
  ASSERT_EQ(spaces.FindList("spaces")->size(), 1u);
  EXPECT_FALSE((*spaces.FindList("spaces"))[0].GetDict().FindList("entries")->empty());
}

TEST(AuxZenSpacesTest, SessionFileGivesTheSidebarOnce) {
  const auto sidebar = ZenSidebarFromSession(Parse(R"({"windows": [
    {"tabs": [{"zenSyncId": "a", "pinned": true, "zenWorkspace": "w", "index": 1,
               "entries": [{"url": "https://a.example/", "title": "A"}]}]},
    {"spaces": [{"uuid": "w", "name": "W"}], "folders": [],
     "tabs": [{"zenSyncId": "a", "pinned": true, "index": 1,
               "entries": [{"url": "https://a.example/"}]}]}
  ]})"));
  ASSERT_TRUE(sidebar);
  EXPECT_EQ(sidebar->FindList("tabs")->size(), 1u);
  EXPECT_EQ(sidebar->FindList("spaces")->size(), 1u);
  EXPECT_FALSE(ZenSidebarFromSession(Parse(R"({"windows": []})")));
}

TEST(AuxZenSpacesTest, PlacesTablesGiveTheSidebar) {
  const auto workspaces = base::JSONReader::Read(R"([
    {"uuid": "w", "name": "Old", "icon": "🌱", "position": 1,
     "theme_colors": "[{\"c\": [255, 0, 0], \"isPrimary\": true}]"}
  ])", base::JSON_PARSE_RFC);
  const auto pins = base::JSONReader::Read(R"([
    {"uuid": "f", "title": "Folder", "workspace_uuid": "w", "is_group": 1},
    {"uuid": "p", "title": "Renamed", "url": "https://p.example/",
     "workspace_uuid": "w", "folder_parent_uuid": "f", "edited_title": 1},
    {"uuid": "e", "title": "Ess", "url": "https://e.example/", "is_essential": 1}
  ])", base::JSON_PARSE_RFC);
  const auto spaces = ZenSpaces(
      ZenSidebarFromPlaces(workspaces->GetList(), pins->GetList()), false);
  EXPECT_EQ(spaces, Parse(R"({
    "spaces": [{"title": "Old", "icon": "🌱", "colors": ["#FF0000"],
                "entries": [{"title": "Folder", "children": [
                  {"title": "Renamed", "url": "https://p.example/", "renamed": true}]}]}],
    "pins": [{"title": "Ess", "url": "https://e.example/"}]
  })"));
}

TEST(AuxZenSpacesTest, DecodesMozLz4) {
  const std::string json = R"({"spaces": [], "tabs": [], "lastCollected": 1})";
  std::string block(json.size() * 2 + 64, '\0');
  const size_t size = compression_encode_buffer(
      reinterpret_cast<uint8_t*>(block.data()), block.size(),
      reinterpret_cast<const uint8_t*>(json.data()), json.size(), nullptr,
      COMPRESSION_LZ4_RAW);
  ASSERT_GT(size, 0u);
  block.resize(size);
  std::string file("mozLz40\0", 8);
  const auto length = base::U32ToLittleEndian(json.size());
  file.append(reinterpret_cast<const char*>(length.data()), length.size());
  file += block;
  EXPECT_EQ(DecodeMozLz4(file, 1024), json);
  EXPECT_FALSE(DecodeMozLz4(file, 8));
  EXPECT_FALSE(DecodeMozLz4(json, 1024));
}

TEST(AuxZenSpacesTest, IconsAndColors) {
  EXPECT_EQ(ZenIcon("chrome://browser/skin/zen-icons/selectable/rocket.svg"), "glyph:launch");
  EXPECT_EQ(ZenIcon("chrome://browser/skin/zen-icons/selectable/unknown.svg"), "");
  EXPECT_EQ(ZenIcon("🚀"), "🚀");
  EXPECT_EQ(ZenIcon("rocket"), "");
  EXPECT_EQ(AsideIcon("shopping_bag"), "glyph:cart");
  EXPECT_EQ(AsideIcon("smile"), "glyph:smile");
  EXPECT_EQ(AsideIcon("slime"), "");
  EXPECT_EQ(CssColor("#abc"), "#AABBCC");
  EXPECT_EQ(CssColor(" #a1b2c3ff "), "#A1B2C3");
  EXPECT_EQ(CssColor("rgb(255, 128, 0)"), "#FF8000");
  EXPECT_EQ(CssColor("rgba(0 0 255 / 0.5)"), "#0000FF");
  EXPECT_FALSE(CssColor("blue"));
  EXPECT_FALSE(CssColor("#12"));
  EXPECT_EQ(ArgbColor(-5715974), "#A8C7FA");
}
}  // namespace
}  // namespace aux_import
