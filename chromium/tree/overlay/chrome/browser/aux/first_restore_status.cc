// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/first_restore_status.h"
#include <memory>
#include <utility>
#include "base/supports_user_data.h"
#include "chrome/browser/profiles/profile.h"
namespace aux {
namespace {
constexpr char kStatusKey[] = "aux.first-restore.presentation";
class StatusData : public base::SupportsUserData::Data {
 public:
  base::DictValue status;
  base::RepeatingClosureList changed;
};
StatusData* DataFor(Profile* profile) {
  auto* data = static_cast<StatusData*>(profile->GetUserData(kStatusKey));
  if (!data) {
    auto created = std::make_unique<StatusData>();
    data = created.get();
    data->status.Set("active", false);
    data->status.Set("status", "none");
    profile->SetUserData(kStatusKey, std::move(created));
  }
  return data;
}
}
base::DictValue FirstRestoreStatus(Profile* profile) {
  return DataFor(profile)->status.Clone();
}
void SetFirstRestoreStatus(Profile* profile, base::DictValue status) {
  auto* data = DataFor(profile);
  if (data->status == status) return;
  data->status = std::move(status);
  data->changed.Notify();
}
base::CallbackListSubscription ObserveFirstRestoreStatus(
    Profile* profile, base::RepeatingClosure changed) {
  return DataFor(profile)->changed.Add(std::move(changed));
}
}
