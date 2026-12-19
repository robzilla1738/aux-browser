// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#include "chrome/browser/ui/tabs/aux_bookmark_tab_representation.h"

#include <memory>
#include <utility>

#include "base/strings/string_number_conversions.h"
#include "base/supports_user_data.h"
#include "content/public/browser/web_contents.h"

namespace aux {
namespace {

struct BookmarkIdentity final : base::SupportsUserData::Data {
  explicit BookmarkIdentity(BookmarkTabRepresentation value)
      : bookmark(std::move(value)) {}

  const BookmarkTabRepresentation bookmark;
};

char kIdentityKey;

}  // namespace

std::optional<BookmarkTabRepresentation> GetBookmarkTabRepresentation(
    const content::WebContents* contents) {
  if (contents) {
    if (auto* data = contents->GetUserData(&kIdentityKey)) {
      return static_cast<const BookmarkIdentity*>(data)->bookmark;
    }
  }
  return std::nullopt;
}

void SetBookmarkTabRepresentation(content::WebContents* contents,
                                  int64_t node_id,
                                  std::string host) {
  if (contents && node_id && !host.empty()) {
    contents->SetUserData(&kIdentityKey, std::make_unique<BookmarkIdentity>(
                                             BookmarkTabRepresentation{
                                                 node_id, std::move(host)}));
  }
}

void ClearBookmarkTabRepresentation(content::WebContents* contents) {
  if (contents) {
    contents->RemoveUserData(&kIdentityKey);
  }
}

void PopulateBookmarkTabRepresentationExtraData(
    const content::WebContents* contents,
    std::map<std::string, std::string>* extra_data) {
  if (!extra_data) {
    return;
  }
  if (auto bookmark = GetBookmarkTabRepresentation(contents)) {
    extra_data->insert_or_assign(kBookmarkTabRepresentationNodeId,
                                 base::NumberToString(bookmark->node_id));
    extra_data->insert_or_assign(kBookmarkTabRepresentationHost,
                                 std::move(bookmark->host));
  }
}

void RestoreBookmarkTabRepresentationFromExtraData(
    content::WebContents* contents,
    const std::map<std::string, std::string>& extra_data) {
  const auto id = extra_data.find(kBookmarkTabRepresentationNodeId);
  const auto host = extra_data.find(kBookmarkTabRepresentationHost);
  int64_t parsed_id;
  if (id != extra_data.end() && host != extra_data.end() &&
      base::StringToInt64(id->second, &parsed_id)) {
    SetBookmarkTabRepresentation(contents, parsed_id, host->second);
  }
}

}  // namespace aux
