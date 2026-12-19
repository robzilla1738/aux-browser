// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_dropped_session_store.h"

#include <memory>
#include <utility>

#include "base/unguessable_token.h"

namespace aux {
namespace {

constexpr char kDroppedSessionStoreKey[] = "aux-dropped-session-store";

struct ProfileStore final : base::SupportsUserData::Data {
  DroppedSessionStore store;
};

DroppedSessionStore& StoreOf(base::SupportsUserData& profile) {
  auto* kept =
      static_cast<ProfileStore*>(profile.GetUserData(kDroppedSessionStoreKey));
  if (!kept) {
    auto made = std::make_unique<ProfileStore>();
    kept = made.get();
    profile.SetUserData(kDroppedSessionStoreKey, std::move(made));
  }
  return kept->store;
}

}  // namespace

DroppedSessionStore::DroppedSessionStore() = default;
DroppedSessionStore::~DroppedSessionStore() = default;

std::string DroppedSessionStore::Keep(std::vector<base::FilePath> files,
                                      base::TimeTicks now) {
  ForgetExpired(now);
  std::string token = base::UnguessableToken::Create().ToString();
  kept_[token] = {std::move(files), now};
  return token;
}

std::vector<base::FilePath> DroppedSessionStore::Take(std::string_view token,
                                                      base::TimeTicks now) {
  ForgetExpired(now);
  auto kept = kept_.find(token);
  if (kept == kept_.end()) return {};
  std::vector<base::FilePath> files = std::move(kept->second.files);
  kept_.erase(kept);
  return files;
}

void DroppedSessionStore::ForgetExpired(base::TimeTicks now) {
  std::erase_if(kept_, [now](const auto& each) {
    return now - each.second.at >= kDroppedSessionsLifetime;
  });
}

std::string KeepDroppedSessions(base::SupportsUserData& profile,
                                std::vector<base::FilePath> files) {
  return StoreOf(profile).Keep(std::move(files), base::TimeTicks::Now());
}

std::vector<base::FilePath> TakeDroppedSessions(base::SupportsUserData& profile,
                                                std::string_view token) {
  return StoreOf(profile).Take(token, base::TimeTicks::Now());
}

}  // namespace aux
