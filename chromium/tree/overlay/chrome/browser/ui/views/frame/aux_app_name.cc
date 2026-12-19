// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_app_name.h"

#include <algorithm>
#include <cstdlib>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "base/i18n/case_conversion.h"
#include "base/strings/string_split.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"

namespace aux {
namespace {

// What sites put between their name and the rest of a title.
constexpr std::u16string_view kSeparators[] = {u" — ", u" – ", u" - ", u" | ",
                                               u" · ", u" • ", u" :: ", u" » "};

// A count the page keeps in its title, "(3) Inbox" or "Inbox (3)", off.
std::u16string_view WithoutCount(std::u16string_view text) {
  auto is_count = [](std::u16string_view part) {
    if (part.size() < 3 || part.front() != u'(' || part.back() != u')')
      return false;
    return std::ranges::all_of(part.substr(1, part.size() - 2),
                               [](char16_t c) { return c >= u'0' && c <= u'9'; });
  };
  text = base::TrimWhitespace(text, base::TRIM_ALL);
  if (size_t space = text.find(u' ');
      space != std::u16string_view::npos && is_count(text.substr(0, space))) {
    text = base::TrimWhitespace(text.substr(space + 1), base::TRIM_ALL);
  }
  if (size_t space = text.rfind(u' ');
      space != std::u16string_view::npos && is_count(text.substr(space + 1))) {
    text = base::TrimWhitespace(text.substr(0, space), base::TRIM_ALL);
  }
  return text;
}

// Letters and digits only, in lower case: "Next.js" and "nextjs" are the same.
std::u16string Folded(std::u16string_view text) {
  std::u16string letters;
  for (char16_t c : base::i18n::ToLower(text)) {
    if (!base::IsUnicodeWhitespace(c) && !base::IsAsciiPunctuation(c))
      letters.push_back(c);
  }
  return letters;
}

// The host's labels that can name a site: not "www", not the last one (the
// top-level domain).
std::vector<std::u16string> NamingLabels(std::string_view host) {
  std::vector<std::string_view> labels = base::SplitStringPiece(
      host, ".", base::TRIM_WHITESPACE, base::SPLIT_WANT_NONEMPTY);
  if (labels.size() > 1) labels.pop_back();
  std::vector<std::u16string> naming;
  for (std::string_view label : labels) {
    if (label != "www") naming.push_back(Folded(base::UTF8ToUTF16(label)));
  }
  return naming;
}

}  // namespace

std::u16string SuggestAppName(std::u16string_view title, std::string_view host) {
  std::vector<std::u16string_view> parts{WithoutCount(title)};
  for (std::u16string_view separator : kSeparators) {
    std::vector<std::u16string_view> split;
    for (std::u16string_view part : parts) {
      for (std::u16string_view piece : base::SplitStringPieceUsingSubstr(
               part, separator, base::TRIM_WHITESPACE, base::SPLIT_WANT_NONEMPTY)) {
        split.push_back(WithoutCount(piece));
      }
    }
    parts = std::move(split);
  }
  std::erase_if(parts, [](std::u16string_view part) { return part.empty(); });
  if (parts.empty()) {
    std::string_view name = host;
    if (base::StartsWith(name, "www.")) name.remove_prefix(4);
    return base::UTF8ToUTF16(name);
  }

  // The part that is the site's name: one a host label spells exactly, else
  // the closest that holds one or is held by one ("Gmail" for mail.google.com,
  // not "alex@example.test").
  const std::vector<std::u16string> labels = NamingLabels(host);
  std::optional<size_t> best;
  size_t best_distance = 0;
  for (size_t i = 0; i < parts.size(); ++i) {
    const std::u16string folded = Folded(parts[i]);
    if (folded.empty()) continue;
    for (const std::u16string& label : labels) {
      if (label.empty()) continue;
      size_t distance;
      if (folded == label) {
        distance = 0;
      } else if (std::min(folded.size(), label.size()) >= 3 &&
                 (folded.find(label) != std::u16string::npos ||
                  label.find(folded) != std::u16string::npos)) {
        distance = folded.size() > label.size() ? folded.size() - label.size()
                                                : label.size() - folded.size();
      } else {
        continue;
      }
      if (!best || distance < best_distance) {
        best = i;
        best_distance = distance;
      }
    }
  }
  return std::u16string(parts[best.value_or(0)]);
}

}  // namespace aux
