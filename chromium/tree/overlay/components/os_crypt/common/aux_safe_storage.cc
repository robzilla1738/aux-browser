// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "components/os_crypt/common/aux_safe_storage.h"

#include <stdlib.h>

#include <atomic>

namespace aux {
namespace {
using Result = SafeStorageLookup::Result;

std::atomic<bool> g_home_is_new = false;

// A new key in Aux's own item, or empty when the Keychain would not keep it.
std::string MakeOwn(AddSafeStorage add, base::FunctionRef<std::string()> new_password) {
  std::string password = new_password();
  return add(kSafeStorageService, kSafeStorageAccount, password) ? password : std::string();
}
}  // namespace

std::string SafeStoragePassword(bool home_is_new,
                                FindSafeStorage find,
                                AddSafeStorage add,
                                base::FunctionRef<std::string()> new_password) {
  SafeStorageLookup own = find(kSafeStorageService, kSafeStorageAccount);
  if (own.result == Result::kFound) return own.password;
  if (own.result == Result::kFailed) return std::string();
  if (home_is_new) return MakeOwn(add, new_password);

  SafeStorageLookup shared = find(kSharedSafeStorageService, kSharedSafeStorageAccount);
  if (shared.result == Result::kFailed) return std::string();
  if (shared.result == Result::kAbsent) return MakeOwn(add, new_password);
  // The copy failing leaves this launch working on the shared item's key; the
  // next launch copies it.
  add(kSafeStorageService, kSafeStorageAccount, shared.password);
  return shared.password;
}

std::string DevelopmentSafeStorageAccount() {
  // The browser checked this home before anything asks for the key.
  const char* home = getenv("AUX_DEVELOPMENT_HOME");
  return home && home[0] == '/' ? std::string(home) : std::string();
}

std::string DevelopmentSafeStoragePassword(std::string_view account,
                                           FindSafeStorage find,
                                           AddSafeStorage add,
                                           base::FunctionRef<std::string()> new_password) {
  if (account.empty()) return std::string();
  SafeStorageLookup own = find(kDevelopmentSafeStorageService, account);
  if (own.result != Result::kAbsent) return own.password;
  std::string password = new_password();
  return add(kDevelopmentSafeStorageService, account, password) ? password : std::string();
}

void SetSafeStorageHomeIsNew(bool is_new) {
  g_home_is_new = is_new;
}

bool SafeStorageHomeIsNew() {
  return g_home_is_new;
}

}  // namespace aux
