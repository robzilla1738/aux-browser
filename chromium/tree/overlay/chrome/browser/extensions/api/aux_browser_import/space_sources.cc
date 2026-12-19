// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_import/space_sources.h"

#include <compression.h>

#include <algorithm>
#include <array>
#include <map>
#include <memory>
#include <set>
#include <utility>
#include <vector>

#include "base/containers/fixed_flat_map.h"
#include "base/containers/span.h"
#include "base/json/json_reader.h"
#include "base/memory/raw_ptr.h"
#include "base/numerics/byte_conversions.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_split.h"
#include "base/strings/string_util.h"
#include "base/strings/stringprintf.h"
#include "url/gurl.h"

namespace aux_import {
namespace {
constexpr size_t kMaxDepth = 64;
constexpr size_t kMaxColors = 3;

std::string Glyph(std::string_view key) {
  return key.empty() ? std::string() : "glyph:" + std::string(key);
}

// An emoji or other short text the person picked; never a path or a URL.
bool IsEmoji(std::string_view icon) {
  return !icon.empty() && icon.size() <= 64 && !base::IsStringASCII(icon) &&
         base::IsStringUTF8(icon);
}

std::optional<std::string> Hex(double red, double green, double blue) {
  auto channel = [](double value) {
    return static_cast<int>(std::lround(std::clamp(value, 0.0, 255.0)));
  };
  return base::StringPrintf("#%02X%02X%02X", channel(red), channel(green),
                            channel(blue));
}

std::optional<double> Number(const base::Value& value) {
  if (value.is_int() || value.is_double()) return value.GetDouble();
  return std::nullopt;
}

// A Zen gradient dot: [r, g, b] for its picked colors, CSS text for a custom one.
std::optional<std::string> ZenColor(const base::DictValue& dot) {
  const auto* color = dot.Find("c");
  if (!color) return std::nullopt;
  if (color->is_string()) return CssColor(color->GetString());
  if (!color->is_list() || color->GetList().size() < 3) return std::nullopt;
  const auto& rgb = color->GetList();
  const auto red = Number(rgb[0]), green = Number(rgb[1]), blue = Number(rgb[2]);
  if (!red || !green || !blue) return std::nullopt;
  return Hex(*red, *green, *blue);
}

base::ListValue ZenColors(const base::DictValue& space) {
  base::ListValue colors;
  const auto* dots = space.FindListByDottedPath("theme.gradientColors");
  if (!dots) return colors;
  std::vector<const base::DictValue*> ordered;
  for (const auto& dot : *dots) {
    if (dot.is_dict()) ordered.push_back(&dot.GetDict());
  }
  // The primary dot is the Space's color; the rest follow in their order.
  std::ranges::stable_partition(ordered, [](const base::DictValue* dot) {
    return dot->FindBool("isPrimary").value_or(false);
  });
  for (const auto* dot : ordered) {
    if (colors.size() == kMaxColors) break;
    if (auto color = ZenColor(*dot);
        color && !std::ranges::contains(colors, base::Value(*color))) {
      colors.Append(std::move(*color));
    }
  }
  return colors;
}

double Position(const base::DictValue& space) {
  if (const auto* value = space.Find("position")) {
    if (auto number = Number(*value)) return *number;
  }
  return 0;
}

const std::string* Text(const base::DictValue& dict, std::string_view key) {
  const auto* text = dict.FindString(key);
  return text && !text->empty() ? text : nullptr;
}

bool Keepable(const GURL& url) {
  return url.is_valid() && (url.SchemeIsHTTPOrHTTPS() || url.SchemeIsFile());
}

// One item of the tree being built: a page, or a folder of them.
struct Node {
  std::string title, url, icon;
  bool renamed = false, folder = false;
  raw_ptr<Node> parent = nullptr;
  std::vector<std::unique_ptr<Node>> children;

  Node* Add(std::unique_ptr<Node> child, size_t index) {
    child->parent = this;
    index = std::min(index, children.size());
    return children.insert(children.begin() + index, std::move(child))->get();
  }
  base::ListValue ChildList() const {
    base::ListValue list;
    for (const auto& child : children) list.Append(child->ToValue());
    return list;
  }
  base::DictValue ToValue() const {
    base::DictValue value;
    value.Set("title", title);
    if (folder) {
      if (!icon.empty()) value.Set("icon", icon);
      value.Set("children", ChildList());
    } else {
      value.Set("url", url);
      if (renamed) value.Set("renamed", true);
    }
    return value;
  }
};

class ZenReader {
 public:
  ZenReader(const base::DictValue& sidebar, bool open_tabs)
      : open_tabs_(open_tabs) {
    if (const auto* folders = sidebar.FindList("folders")) {
      for (const auto& folder : *folders) {
        const auto* dict = folder.GetIfDict();
        const auto* id = dict ? Text(*dict, "id") : nullptr;
        if (id && folders_.emplace(*id, dict).second) folder_order_.push_back(*id);
      }
    }
    if (const auto* groups = sidebar.FindList("groups")) {
      for (const auto& group : *groups) {
        const auto* dict = group.GetIfDict();
        const auto* id = dict ? Text(*dict, "id") : nullptr;
        if (id) groups_.emplace(*id, dict);
      }
    }
    std::vector<const base::DictValue*> spaces;
    if (const auto* list = sidebar.FindList("spaces")) {
      for (const auto& space : *list) {
        const auto* dict = space.GetIfDict();
        if (dict && Text(*dict, "uuid")) spaces.push_back(dict);
      }
    }
    std::ranges::stable_sort(spaces, {}, [](const base::DictValue* space) {
      return Position(*space);
    });
    for (const auto* space : spaces) {
      if (space_index_.contains(*space->FindString("uuid"))) continue;
      space_index_.emplace(*space->FindString("uuid"), spaces_.size());
      spaces_.push_back({space});
    }
    tabs_ = sidebar.FindList("tabs");
  }

  base::DictValue Read() {
    if (spaces_.empty()) return {};
    if (tabs_) {
      for (const auto& tab : *tabs_) {
        if (tab.is_dict()) AddTab(tab.GetDict());
      }
    }
    PlaceEmptyFolders();
    base::ListValue spaces;
    for (const auto& space : spaces_) {
      const auto* name = Text(*space.source, "name");
      base::DictValue row;
      row.Set("title", name ? *name : "Untitled Space");
      if (const auto* icon = space.source->FindString("icon")) {
        if (auto glyph = ZenIcon(*icon); !glyph.empty()) row.Set("icon", glyph);
      }
      if (auto colors = ZenColors(*space.source); !colors.empty())
        row.Set("colors", std::move(colors));
      row.Set("entries", space.pinned.ChildList());
      if (open_tabs_) row.Set("tabs", space.open.ChildList());
      spaces.Append(std::move(row));
    }
    return base::DictValue()
        .Set("spaces", std::move(spaces))
        .Set("pins", essentials_.ChildList());
  }

 private:
  struct Space {
    raw_ptr<const base::DictValue> source;
    Node pinned, open;
  };

  size_t SpaceOf(const std::string* workspace) const {
    if (!workspace) return 0;
    const auto found = space_index_.find(*workspace);
    return found == space_index_.end() ? 0 : found->second;
  }

  Node* RootFor(bool essential, bool pinned, size_t space) {
    if (essential) return &essentials_;
    return pinned ? &spaces_[space].pinned : &spaces_[space].open;
  }

  // The folder a tab or folder sits in: split views are not folders here, so
  // their tabs go to the folder around them.
  std::string ParentOf(std::string id) const {
    std::set<std::string> seen;
    while (!id.empty() && seen.insert(id).second && seen.size() <= kMaxDepth) {
      if (const auto folder = folders_.find(id); folder != folders_.end()) {
        if (!folder->second->FindBool("splitViewGroup").value_or(false)) return id;
        const auto* parent = Text(*folder->second, "parentId");
        id = parent ? *parent : std::string();
        continue;
      }
      if (const auto group = groups_.find(id); group != groups_.end()) {
        if (!group->second->FindBool("splitView").value_or(false)) return id;
      }
      return {};
    }
    return {};
  }

  // The node for folder or group `id` under `root`, made with its own parents
  // the first time it is needed.
  Node* Folder(Node* root, const std::string& id, size_t depth = 0) {
    const auto key = std::make_pair(root, id);
    if (const auto found = nodes_.find(key); found != nodes_.end()) return found->second;
    // A folder inside itself, however far down, sits at the top instead.
    if (depth > kMaxDepth || !building_.insert(key).second) return root;
    const base::DictValue* source = nullptr;
    if (const auto folder = folders_.find(id); folder != folders_.end()) {
      source = folder->second;
    } else if (const auto group = groups_.find(id); group != groups_.end()) {
      source = group->second;
    }
    if (!source) return root;
    Node* parent = root;
    if (const auto* parent_id = Text(*source, "parentId")) {
      if (const auto outer = ParentOf(*parent_id); !outer.empty() && outer != id)
        parent = Folder(root, outer, depth + 1);
    }
    auto node = std::make_unique<Node>();
    node->folder = true;
    const auto* name = Text(*source, "name");
    node->title = name ? *name : "Untitled Folder";
    if (const auto* icon = source->FindString("userIcon")) node->icon = ZenIcon(*icon);
    Node* made = parent->Add(std::move(node), parent->children.size());
    nodes_.emplace(key, made);
    building_.erase(key);
    placed_.insert(id);
    return made;
  }

  void AddTab(const base::DictValue& tab) {
    if (tab.FindBool("zenIsGlance").value_or(false) ||
        tab.FindBool("zenIsEmpty").value_or(false)) {
      return;
    }
    const bool essential = tab.FindBool("zenEssential").value_or(false);
    const bool pinned = essential || tab.FindBool("pinned").value_or(false);
    if (!pinned && !open_tabs_) return;
    // Reopening a pin navigates to the URL recorded when it was pinned.
    const base::DictValue* page = nullptr;
    if (pinned) page = tab.FindDictByDottedPath("_zenPinnedInitialState.entry");
    if (!page || !Text(*page, "url")) {
      if (const auto* entries = tab.FindList("entries"); entries && !entries->empty()) {
        const int index = std::clamp(tab.FindInt("index").value_or(
                                         static_cast<int>(entries->size())),
                                     1, static_cast<int>(entries->size()));
        page = (*entries)[index - 1].GetIfDict();
      }
    }
    const auto* url_text = page ? Text(*page, "url") : nullptr;
    const GURL url(url_text ? *url_text : std::string());
    if (!Keepable(url)) return;
    auto node = std::make_unique<Node>();
    node->url = url.spec();
    if (const auto* label = Text(tab, "zenStaticLabel")) {
      node->title = *label;
      node->renamed = true;
    } else if (const auto* title = Text(*page, "title")) {
      node->title = *title;
    } else {
      node->title = node->url;
    }
    Node* root = RootFor(essential, pinned, SpaceOf(Text(tab, "zenWorkspace")));
    Node* parent = root;
    if (const auto* group = Text(tab, "groupId")) {
      if (const auto folder = ParentOf(*group); !folder.empty())
        parent = Folder(root, folder);
    }
    Node* made = parent->Add(std::move(node), parent->children.size());
    if (const auto* id = Text(tab, "zenSyncId")) tabs_by_id_.emplace(*id, made);
  }

  // A folder with no pages yet still belongs where Zen showed it.
  void PlaceEmptyFolders() {
    for (const auto& id : folder_order_) {
      if (!placed_.contains(id) &&
          !folders_.at(id)->FindBool("splitViewGroup").value_or(false)) {
        PlaceFolder(id, 0);
      }
    }
  }

  Node* PlaceFolder(const std::string& id, size_t depth) {
    const auto& folder = *folders_.at(id);
    const bool essential = folder.FindBool("essential").value_or(false);
    Node* root = RootFor(essential, true, SpaceOf(Text(folder, "workspaceId")));
    const auto key = std::make_pair(root, id);
    if (const auto found = nodes_.find(key); found != nodes_.end()) return found->second;
    if (depth > kMaxDepth || !building_.insert(key).second) return nullptr;
    Node* parent = root;
    if (const auto* parent_id = Text(folder, "parentId")) {
      const auto outer = ParentOf(*parent_id);
      if (!outer.empty() && outer != id && folders_.contains(outer)) {
        if (Node* node = PlaceFolder(outer, depth + 1)) parent = node;
      }
    }
    // After the item Zen showed it under, else at the end.
    size_t index = parent->children.size();
    const auto* type = folder.FindStringByDottedPath("prevSiblingInfo.type");
    const auto* sibling_id = folder.FindStringByDottedPath("prevSiblingInfo.id");
    if (type && *type == "start") {
      index = 0;
    } else if (type && sibling_id) {
      Node* sibling = nullptr;
      if (*type == "tab") {
        if (const auto found = tabs_by_id_.find(*sibling_id); found != tabs_by_id_.end())
          sibling = found->second;
      } else if (const auto found = nodes_.find(std::make_pair(root, *sibling_id));
                 found != nodes_.end()) {
        sibling = found->second;
      }
      if (sibling && sibling->parent == parent) {
        const auto at = std::ranges::find_if(parent->children, [&](const auto& child) {
          return child.get() == sibling;
        });
        index = static_cast<size_t>(at - parent->children.begin()) + 1;
      }
    }
    auto node = std::make_unique<Node>();
    node->folder = true;
    const auto* name = Text(folder, "name");
    node->title = name ? *name : "Untitled Folder";
    if (const auto* icon = folder.FindString("userIcon")) node->icon = ZenIcon(*icon);
    Node* made = parent->Add(std::move(node), index);
    nodes_.emplace(key, made);
    building_.erase(key);
    placed_.insert(id);
    return made;
  }

  const bool open_tabs_;
  std::map<std::string, raw_ptr<const base::DictValue>> folders_, groups_;
  std::vector<std::string> folder_order_;
  std::map<std::string, size_t> space_index_;
  std::vector<Space> spaces_;
  raw_ptr<const base::ListValue> tabs_ = nullptr;
  Node essentials_;
  std::map<std::pair<Node*, std::string>, raw_ptr<Node>> nodes_;
  std::set<std::pair<Node*, std::string>> building_;
  std::map<std::string, raw_ptr<Node>> tabs_by_id_;
  std::set<std::string> placed_;
};

std::optional<std::string> ColumnText(const base::DictValue& row, std::string_view key) {
  const auto* text = row.FindString(key);
  if (!text || text->empty()) return std::nullopt;
  return *text;
}

bool ColumnTrue(const base::DictValue& row, std::string_view key) {
  const auto* value = row.Find(key);
  return value && ((value->is_int() && value->GetInt() != 0) ||
                   (value->is_bool() && value->GetBool()));
}
}  // namespace

std::optional<std::string> DecodeMozLz4(std::string_view file, size_t max_size) {
  constexpr std::string_view kMagic("mozLz40\0", 8);
  constexpr size_t kHeaderSize = kMagic.size() + sizeof(uint32_t);
  if (file.size() <= kHeaderSize || !file.starts_with(kMagic)) return std::nullopt;
  const auto bytes = base::as_byte_span(file);
  const uint32_t size =
      base::U32FromLittleEndian(bytes.subspan<kMagic.size(), sizeof(uint32_t)>());
  if (!size || size > max_size) return std::nullopt;
  std::string decoded(size, '\0');
  const auto block = bytes.subspan(kHeaderSize);
  if (compression_decode_buffer(reinterpret_cast<uint8_t*>(decoded.data()),
                                decoded.size(), block.data(), block.size(),
                                nullptr, COMPRESSION_LZ4_RAW) != size) {
    return std::nullopt;
  }
  return decoded;
}

base::DictValue ZenSpaces(const base::DictValue& sidebar, bool open_tabs) {
  return ZenReader(sidebar, open_tabs).Read();
}

std::optional<base::DictValue> ZenSidebarFromSession(const base::DictValue& session) {
  const auto* windows = session.FindList("windows");
  if (!windows || windows->empty()) return std::nullopt;
  base::DictValue sidebar;
  const base::DictValue* first = nullptr;
  for (const auto& window : *windows) {
    const auto* dict = window.GetIfDict();
    if (!dict) continue;
    if (!first) first = dict;
    if (const auto* spaces = dict->FindList("spaces"); spaces && !spaces->empty()) {
      first = dict;
      break;
    }
  }
  if (!first) return std::nullopt;
  for (const char* key : {"spaces", "folders", "groups"}) {
    if (const auto* list = first->FindList(key)) sidebar.Set(key, list->Clone());
  }
  // Every window shows the same sidebar; a tab open in two counts once.
  base::ListValue tabs;
  std::set<std::string> seen;
  for (const auto& window : *windows) {
    const auto* dict = window.GetIfDict();
    const auto* list = dict ? dict->FindList("tabs") : nullptr;
    if (!list) continue;
    for (const auto& tab : *list) {
      const auto* data = tab.GetIfDict();
      if (!data) continue;
      const auto* id = Text(*data, "zenSyncId");
      if (id && !seen.insert(*id).second) continue;
      tabs.Append(data->Clone());
    }
  }
  sidebar.Set("tabs", std::move(tabs));
  return sidebar;
}

base::DictValue ZenSidebarFromPlaces(const base::ListValue& workspaces,
                                     const base::ListValue& pins) {
  base::ListValue spaces;
  for (const auto& value : workspaces) {
    const auto* row = value.GetIfDict();
    const auto uuid = row ? ColumnText(*row, "uuid") : std::nullopt;
    if (!uuid) continue;
    base::DictValue space;
    space.Set("uuid", *uuid);
    if (auto name = ColumnText(*row, "name")) space.Set("name", *name);
    if (auto icon = ColumnText(*row, "icon")) space.Set("icon", *icon);
    if (const auto* position = row->Find("position"); position && Number(*position))
      space.Set("position", *Number(*position));
    if (auto colors = ColumnText(*row, "theme_colors")) {
      if (auto parsed = base::JSONReader::Read(*colors, base::JSON_PARSE_RFC, 16);
          parsed && parsed->is_list()) {
        space.SetByDottedPath("theme.gradientColors", std::move(*parsed).TakeList());
      }
    }
    spaces.Append(std::move(space));
  }
  base::ListValue tabs, folders;
  for (const auto& value : pins) {
    const auto* row = value.GetIfDict();
    const auto uuid = row ? ColumnText(*row, "uuid") : std::nullopt;
    if (!uuid) continue;
    auto parent = ColumnText(*row, "folder_parent_uuid");
    if (!parent) parent = ColumnText(*row, "parent_uuid");
    const auto workspace = ColumnText(*row, "workspace_uuid");
    const bool essential = ColumnTrue(*row, "is_essential");
    const auto title = ColumnText(*row, "title");
    if (ColumnTrue(*row, "is_group")) {
      base::DictValue folder;
      folder.Set("id", *uuid);
      folder.Set("pinned", true);
      folder.Set("essential", essential);
      if (title) folder.Set("name", *title);
      if (parent) folder.Set("parentId", *parent);
      if (workspace) folder.Set("workspaceId", *workspace);
      if (auto icon = ColumnText(*row, "folder_icon")) folder.Set("userIcon", *icon);
      folders.Append(std::move(folder));
      continue;
    }
    const auto url = ColumnText(*row, "url");
    if (!url) continue;
    base::DictValue entry;
    entry.Set("url", *url);
    if (title) entry.Set("title", *title);
    base::DictValue tab;
    tab.Set("zenSyncId", *uuid);
    tab.Set("pinned", true);
    tab.Set("zenEssential", essential);
    if (workspace) tab.Set("zenWorkspace", *workspace);
    if (parent) tab.Set("groupId", *parent);
    if (title && ColumnTrue(*row, "edited_title")) tab.Set("zenStaticLabel", *title);
    tab.Set("entries", base::ListValue().Append(std::move(entry)));
    tab.Set("index", 1);
    tabs.Append(std::move(tab));
  }
  return base::DictValue()
      .Set("spaces", std::move(spaces))
      .Set("tabs", std::move(tabs))
      .Set("folders", std::move(folders));
}

std::string ZenIcon(std::string_view icon) {
  if (IsEmoji(icon)) return std::string(icon);
  // chrome://browser/skin/zen-icons/selectable/<name>.svg
  if (!icon.ends_with(".svg")) return {};
  const auto slash = icon.rfind('/');
  const auto name = icon.substr(slash == std::string_view::npos ? 0 : slash + 1,
                                icon.size() - 4 - (slash == std::string_view::npos ? 0 : slash + 1));
  static constexpr auto kGlyphs = base::MakeFixedFlatMap<std::string_view, std::string_view>({
      {"airplane", "travel"}, {"bell", "bell"}, {"book", "book"},
      {"bookmark", "bookmark"}, {"briefcase", "work"}, {"brush", "art"},
      {"build", "tools"}, {"cafe", "coffee"}, {"chat", "chat"},
      {"circle", "circle"}, {"cloud", "cloud"}, {"code", "code"},
      {"coins", "money"}, {"cutlery", "food"}, {"flag", "flag"},
      {"flame", "flame"}, {"flask", "science"}, {"folder", "folder"},
      {"game-controller", "games"}, {"globe", "globe"}, {"globe-1", "globe"},
      {"heart", "heart"}, {"image", "camera"}, {"leaf", "leaf"},
      {"lightning", "bolt"}, {"location", "location"}, {"lock-closed", "lock"},
      {"logo-usd", "money"}, {"mail", "mail"}, {"map", "location"},
      {"moon", "moon"}, {"music", "music"}, {"page", "notes"},
      {"palette", "palette"}, {"paw", "pets"}, {"people", "people"},
      {"planet", "globe"}, {"present", "gift"}, {"rocket", "launch"},
      {"school", "school"}, {"square", "square"}, {"star", "star"},
      {"star-1", "star"}, {"stats-chart", "chart"}, {"sun", "sun"},
      {"tada", "sparkles"}, {"terminal", "terminal"}, {"ticket", "ticket"},
      {"time", "clock"}, {"video", "movies"}, {"volume-high", "audio"},
      {"wallet", "money"}, {"weight", "fitness"},
  });
  const auto found = kGlyphs.find(name);
  return found == kGlyphs.end() ? std::string() : Glyph(found->second);
}

std::string AsideIcon(std::string_view icon) {
  static constexpr auto kGlyphs = base::MakeFixedFlatMap<std::string_view, std::string_view>({
      {"atom", "atom"}, {"banknote", "banknote"}, {"bell", "bell"},
      {"book", "book"}, {"bubble", "chat"}, {"chart", "chart"},
      {"clock", "clock"}, {"cursor", "pointer"}, {"flame", "flame"},
      {"form_circle", "circle"}, {"form_diamond", "diamond"},
      {"form_square", "square"}, {"half_circle", "contrast"},
      {"headphones", "audio"}, {"hourglass", "hourglass"},
      {"magic_book", "journal"}, {"magic_wand", "magic"}, {"map_pin", "location"},
      {"moon", "moon"}, {"palette", "palette"}, {"pencil", "pencil"},
      {"pin", "pin"}, {"rocket", "launch"}, {"shopping_bag", "cart"},
      {"smile", "smile"}, {"suitcase", "suitcase"}, {"telescope", "telescope"},
      {"thumbs_up", "like"}, {"ticket", "ticket"}, {"trophy", "trophy"},
      {"zap", "bolt"},
  });
  const auto found = kGlyphs.find(icon);
  return found == kGlyphs.end() ? std::string() : Glyph(found->second);
}

std::optional<std::string> CssColor(std::string_view css) {
  const auto text = base::TrimWhitespaceASCII(css, base::TRIM_ALL);
  if (text.starts_with('#')) {
    const auto digits = text.substr(1);
    if ((digits.size() != 3 && digits.size() != 6 && digits.size() != 8) ||
        !std::ranges::all_of(digits, base::IsHexDigit<char>)) {
      return std::nullopt;
    }
    if (digits.size() == 3) {
      return base::ToUpperASCII(base::StringPrintf("#%c%c%c%c%c%c", digits[0],
                                                   digits[0], digits[1], digits[1],
                                                   digits[2], digits[2]));
    }
    return "#" + base::ToUpperASCII(digits.substr(0, 6));
  }
  const auto lower = base::ToLowerASCII(text);
  std::string_view body = lower;
  if (body.starts_with("rgba(")) {
    body.remove_prefix(5);
  } else if (body.starts_with("rgb(")) {
    body.remove_prefix(4);
  } else {
    return std::nullopt;
  }
  if (!body.ends_with(')')) return std::nullopt;
  body.remove_suffix(1);
  const auto parts = base::SplitStringPiece(body, ", /", base::TRIM_WHITESPACE,
                                            base::SPLIT_WANT_NONEMPTY);
  if (parts.size() < 3) return std::nullopt;
  std::array<double, 3> rgb;
  for (size_t index = 0; index < 3; ++index) {
    auto part = parts[index];
    const bool percent = part.ends_with('%');
    if (percent) part.remove_suffix(1);
    if (!base::StringToDouble(part, &rgb[index])) return std::nullopt;
    if (percent) rgb[index] *= 2.55;
  }
  return Hex(rgb[0], rgb[1], rgb[2]);
}

std::string ArgbColor(int argb) {
  const auto value = static_cast<uint32_t>(argb);
  return base::StringPrintf("#%02X%02X%02X", (value >> 16) & 0xFF,
                            (value >> 8) & 0xFF, value & 0xFF);
}
}  // namespace aux_import
