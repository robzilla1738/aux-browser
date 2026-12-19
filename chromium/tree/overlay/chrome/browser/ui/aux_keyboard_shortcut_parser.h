// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_AUX_KEYBOARD_SHORTCUT_PARSER_H_
#define CHROME_BROWSER_UI_AUX_KEYBOARD_SHORTCUT_PARSER_H_
#include <algorithm>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <utility>
#include <vector>
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_split.h"
#include "base/values.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/events/event_constants.h"
namespace aux {
// Match the key vocabulary emitted by the capture hook,
// including backslash/minus, which ui::Command's extension grammar omits.
inline std::optional<ui::Accelerator> ParseKeyboardShortcut(
    std::string_view value) {
  const auto parts = base::SplitStringPiece(value, "+", base::KEEP_WHITESPACE,
                                            base::SPLIT_WANT_ALL);
  if (parts.size() < 2 || parts.size() > 5)
    return std::nullopt;
  int flags = 0;
  for (size_t i = 0; i + 1 < parts.size(); ++i) {
    int flag = 0;
    if (parts[i] == "Ctrl")
      flag = ui::EF_CONTROL_DOWN;
    else if (parts[i] == "Alt")
      flag = ui::EF_ALT_DOWN;
    else if (parts[i] == "Command")
      flag = ui::EF_COMMAND_DOWN;
    else if (parts[i] == "Shift")
      flag = ui::EF_SHIFT_DOWN;
    else
      return std::nullopt;
    if (flags & flag)
      return std::nullopt;
    flags |= flag;
  }
  const auto key = parts.back();
  ui::KeyboardCode code = ui::VKEY_UNKNOWN;
  if (key.size() == 1 && key[0] >= 'A' && key[0] <= 'Z')
    code = static_cast<ui::KeyboardCode>(ui::VKEY_A + key[0] - 'A');
  else if (key.size() == 1 && key[0] >= '0' && key[0] <= '9')
    code = static_cast<ui::KeyboardCode>(ui::VKEY_0 + key[0] - '0');
  else {
    constexpr std::pair<std::string_view, ui::KeyboardCode> keys[] = {
        {"Down", ui::VKEY_DOWN},     {"Left", ui::VKEY_LEFT},
        {"Right", ui::VKEY_RIGHT},   {"Up", ui::VKEY_UP},
        {"\\", ui::VKEY_OEM_5},      {"Comma", ui::VKEY_OEM_COMMA},
        {"Delete", ui::VKEY_DELETE}, {"End", ui::VKEY_END},
        {"Home", ui::VKEY_HOME},     {"Insert", ui::VKEY_INSERT},
        {"-", ui::VKEY_OEM_MINUS},   {"PageDown", ui::VKEY_NEXT},
        {"PageUp", ui::VKEY_PRIOR},  {"Period", ui::VKEY_OEM_PERIOD},
        {"Space", ui::VKEY_SPACE},   {"Tab", ui::VKEY_TAB},
        {"Equal", ui::VKEY_OEM_PLUS}, {"Slash", ui::VKEY_OEM_2},
        {"Semicolon", ui::VKEY_OEM_1}, {"Quote", ui::VKEY_OEM_7},
        {"BracketLeft", ui::VKEY_OEM_4}, {"BracketRight", ui::VKEY_OEM_6},
        {"Backquote", ui::VKEY_OEM_3}, {"Backspace", ui::VKEY_BACK},
        {"Enter", ui::VKEY_RETURN},
        {"F1", ui::VKEY_F1},         {"F2", ui::VKEY_F2},
        {"F3", ui::VKEY_F3},         {"F4", ui::VKEY_F4},
        {"F5", ui::VKEY_F5},         {"F6", ui::VKEY_F6},
        {"F7", ui::VKEY_F7},         {"F8", ui::VKEY_F8},
        {"F9", ui::VKEY_F9},         {"F10", ui::VKEY_F10},
        {"F11", ui::VKEY_F11},       {"F12", ui::VKEY_F12}};
    for (const auto& [name, candidate] : keys)
      if (key == name)
        code = candidate;
  }
  // Only a function key can stand without a modifier.
  if (code == ui::VKEY_UNKNOWN ||
      (!(flags & (ui::EF_CONTROL_DOWN | ui::EF_ALT_DOWN | ui::EF_COMMAND_DOWN)) &&
       (code < ui::VKEY_F1 || code > ui::VKEY_F12)))
    return std::nullopt;
  return ui::Accelerator(code, flags);
}

// A chord `command` had by default in an earlier release and no longer has,
// because another command's default took it: Copy URL's ⇧⌘C, now Smart Copy's.
struct RetiredDefault {
  int command;
  std::string_view shortcut;
};

// A command's default shortcut, `initial`, or none when the user's saved
// shortcuts, `saved` (command id as text to its chord, as Settings › Shortcuts
// keeps them), already give that chord to another command `is_command` knows,
// or cleared it from the command that had it by default before (`retired`).
// A default that comes with a later release never takes keys the user chose:
// the new command starts without a shortcut, and the user can give it one.
template <typename IsCommand>
std::string_view DefaultUnlessSaved(std::string_view initial,
                                    int command,
                                    const base::DictValue& saved,
                                    IsCommand is_command,
                                    std::span<const RetiredDefault> retired) {
  const auto chord = ParseKeyboardShortcut(initial);
  if (!chord)
    return initial;
  for (const auto [key, value] : saved) {
    int other = 0;
    if (value.is_string() && base::StringToInt(key, &other) &&
        other != command && is_command(other) &&
        ParseKeyboardShortcut(value.GetString()) == chord)
      return {};
  }
  for (const RetiredDefault& entry : retired) {
    const std::string* kept =
        saved.FindString(base::NumberToString(entry.command));
    if (entry.command != command && kept && kept->empty() &&
        ParseKeyboardShortcut(entry.shortcut) == chord)
      return {};
  }
  return initial;
}

// The commands an import saves without a shortcut so keys the user freed stay
// free. The import's table, `mappings`, clears a retired default, and
// normalizing it, into `normalized`, drops that entry because the command has
// no default today. The clear is the user's earlier one when the profile's
// shortcuts before the import, `saved`, clear it too or leave the command
// unset (an older exported file); a command the user moves off keys today
// frees them for their new default. Each of `commands` whose default
// (`default_of`) is that chord, and which `mappings` doesn't set, keeps it
// free itself. A table without the clear (a reset) frees nothing.
template <typename DefaultOf>
std::vector<int> CommandsKeepingRetiredChordsFree(
    const base::DictValue& saved,
    const base::DictValue& mappings,
    const base::DictValue& normalized,
    std::span<const int> commands,
    DefaultOf default_of,
    std::span<const RetiredDefault> retired) {
  auto cleared = [](const base::DictValue& table, std::string_view key) {
    const std::string* value = table.FindString(key);
    return value && value->empty();
  };
  std::vector<int> keep_free;
  for (const RetiredDefault& entry : retired) {
    const std::string key = base::NumberToString(entry.command);
    const std::string* before = saved.FindString(key);
    if ((before && !before->empty()) || !cleared(mappings, key) ||
        cleared(normalized, key))
      continue;
    const auto chord = ParseKeyboardShortcut(entry.shortcut);
    for (const int command : commands) {
      if (command != entry.command &&
          !mappings.contains(base::NumberToString(command)) &&
          ParseKeyboardShortcut(default_of(command)) == chord &&
          !std::ranges::contains(keep_free, command))
        keep_free.push_back(command);
    }
  }
  return keep_free;
}

// Retargets every `space-target-*` entry in `overrides` matching
// `(old_group, old_id)` to `(new_group, new_id)`. Returns whether any changed.
inline bool RemapSpaceShortcutOverrides(base::DictValue& overrides,
                                        std::string_view old_group,
                                        std::string_view old_id,
                                        std::string_view new_group,
                                        std::string_view new_id) {
  if (old_group == new_group && old_id == new_id) return false;
  bool changed = false;
  for (auto [key, value] : overrides) {
    if (!key.starts_with("space-target-") || !value.is_dict()) continue;
    auto& dict = value.GetDict();
    const auto* group = dict.FindString("group");
    const auto* id = dict.FindString("id");
    if (!group || !id || *group != old_group || *id != old_id) continue;
    dict.Set("group", new_group);
    dict.Set("id", new_id);
    changed = true;
  }
  return changed;
}
}  // namespace aux
#endif
