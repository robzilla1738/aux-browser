// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef COMPONENTS_OS_CRYPT_COMMON_AUX_SAFE_STORAGE_H_
#define COMPONENTS_OS_CRYPT_COMMON_AUX_SAFE_STORAGE_H_

#include <string>
#include <string_view>

#include "base/functional/function_ref.h"

namespace aux {

// Aux's own Keychain item for the key its profile data is encrypted under.
// Like the upstream names these are not localized: they find the key.
inline constexpr char kSafeStorageService[] = "Aux Safe Storage";
inline constexpr char kSafeStorageAccount[] = "Aux";
// The item every Chromium without a brand of its own shares, which Aux used
// through build 667. Whichever app made it first owns it, so on a Mac where
// that was another Chromium (a test browser, an automation tool) macOS asked
// for the login password at Aux's first launch, before Aux had said anything.
inline constexpr char kSharedSafeStorageService[] = "Chromium Safe Storage";
inline constexpr char kSharedSafeStorageAccount[] = "Chromium";

// What a Keychain lookup came to. `kFailed` is anything but found or absent:
// the person said no, the Keychain is locked, an error.
struct SafeStorageLookup {
  enum class Result { kFound, kAbsent, kFailed };
  Result result = Result::kFailed;
  std::string password;
};
using FindSafeStorage =
    base::FunctionRef<SafeStorageLookup(std::string_view service, std::string_view account)>;
using AddSafeStorage = base::FunctionRef<
    bool(std::string_view service, std::string_view account, const std::string& password)>;

// The key this home's data is encrypted under, or empty when it cannot be
// read now (the caller treats that as "not available this launch").
//
// Aux's own item, when it has one. Otherwise a home that may hold data from
// an earlier build takes the key it was encrypted under, the shared item's,
// and keeps a copy in Aux's own item, so the shared one is never needed
// again; the shared item is left as it is. A new key is made only when no
// earlier key can exist: a home that is new this launch (`home_is_new`, and
// then the shared item is not looked at at all), or one whose shared item is
// absent. A shared item that cannot be read gives empty and makes nothing, so
// data under its key is never orphaned by a new one.
std::string SafeStoragePassword(bool home_is_new,
                                FindSafeStorage find,
                                AddSafeStorage add,
                                base::FunctionRef<std::string()> new_password);

// A development build (not is_official_build) keeps its key in an item of its
// own for each development home, named by the home's path, and never looks at
// the installed Aux's item or the shared one: a development home holds no data
// from an earlier build. The account is empty when there is no development home.
inline constexpr char kDevelopmentSafeStorageService[] = "Aux Development Safe Storage";
std::string DevelopmentSafeStorageAccount();
std::string DevelopmentSafeStoragePassword(std::string_view account,
                                           FindSafeStorage find,
                                           AddSafeStorage add,
                                           base::FunctionRef<std::string()> new_password);

// Whether this launch began with no Aux data in its home, said once by the
// browser before anything asks for the key. Unsaid, a home counts as one that
// may hold data.
void SetSafeStorageHomeIsNew(bool is_new);
bool SafeStorageHomeIsNew();

}  // namespace aux

#endif  // COMPONENTS_OS_CRYPT_COMMON_AUX_SAFE_STORAGE_H_
