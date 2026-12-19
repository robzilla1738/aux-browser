// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "components/os_crypt/common/aux_safe_storage.h"

#include <map>
#include <optional>
#include <string>
#include <vector>

#include "testing/gtest/include/gtest/gtest.h"

namespace aux {
namespace {
using Result = SafeStorageLookup::Result;

// A Keychain of items by service, any of which can refuse to be read or kept.
struct Keychain {
  std::map<std::string, std::string> items;
  std::vector<std::string> unreadable;
  bool keeps = true;
  std::vector<std::string> looked_at;

  std::string Password(bool home_is_new) {
    return SafeStoragePassword(
        home_is_new,
        [&](std::string_view service, std::string_view) {
          looked_at.emplace_back(service);
          if (std::ranges::count(unreadable, service)) return SafeStorageLookup{Result::kFailed, {}};
          auto item = items.find(std::string(service));
          return item == items.end() ? SafeStorageLookup{Result::kAbsent, {}}
                                     : SafeStorageLookup{Result::kFound, item->second};
        },
        [&](std::string_view service, std::string_view, const std::string& password) {
          if (keeps) items[std::string(service)] = password;
          return keeps;
        },
        [] { return std::string("new-key"); });
  }

  std::string DevelopmentPassword(std::string_view account) {
    return DevelopmentSafeStoragePassword(
        account,
        [&](std::string_view service, std::string_view named) {
          const auto key = std::string(service) + "/" + std::string(named);
          looked_at.push_back(key);
          if (std::ranges::count(unreadable, key)) return SafeStorageLookup{Result::kFailed, {}};
          auto item = items.find(key);
          return item == items.end() ? SafeStorageLookup{Result::kAbsent, {}}
                                     : SafeStorageLookup{Result::kFound, item->second};
        },
        [&](std::string_view service, std::string_view named, const std::string& password) {
          if (keeps) items[std::string(service) + "/" + std::string(named)] = password;
          return keeps;
        },
        [] { return std::string("new-key"); });
  }
};

TEST(AuxSafeStorage, ANewHomeMakesItsOwnKeyAndNeverLooksAtTheSharedItem) {
  Keychain keychain{.items = {{kSharedSafeStorageService, "another-apps-key"}}};
  EXPECT_EQ(keychain.Password(true), "new-key");
  EXPECT_EQ(keychain.items[kSafeStorageService], "new-key");
  EXPECT_EQ(keychain.items[kSharedSafeStorageService], "another-apps-key");
  EXPECT_EQ(keychain.looked_at, std::vector<std::string>{kSafeStorageService});
}

TEST(AuxSafeStorage, AHomeWithDataKeepsTheKeyItWasEncryptedUnderAndCopiesItOnce) {
  Keychain keychain{.items = {{kSharedSafeStorageService, "the-homes-key"}}};
  EXPECT_EQ(keychain.Password(false), "the-homes-key");
  EXPECT_EQ(keychain.items[kSafeStorageService], "the-homes-key");
  EXPECT_EQ(keychain.items[kSharedSafeStorageService], "the-homes-key");
  // From then on only Aux's own item is read, new home or not.
  keychain.looked_at.clear();
  EXPECT_EQ(keychain.Password(false), "the-homes-key");
  EXPECT_EQ(keychain.looked_at, std::vector<std::string>{kSafeStorageService});
}

TEST(AuxSafeStorage, ASharedItemThatCannotBeReadMakesNoKey) {
  Keychain keychain{.items = {{kSharedSafeStorageService, "the-homes-key"}},
                    .unreadable = {kSharedSafeStorageService}};
  EXPECT_EQ(keychain.Password(false), "");
  EXPECT_FALSE(keychain.items.contains(kSafeStorageService));
  // Allowed at a later launch, the home has its key back.
  keychain.unreadable.clear();
  EXPECT_EQ(keychain.Password(false), "the-homes-key");
}

TEST(AuxSafeStorage, AHomeWithNoSharedItemMakesItsOwnKey) {
  Keychain keychain;
  EXPECT_EQ(keychain.Password(false), "new-key");
  EXPECT_EQ(keychain.items[kSafeStorageService], "new-key");
  EXPECT_FALSE(keychain.items.contains(kSharedSafeStorageService));
}

TEST(AuxSafeStorage, AnOwnItemThatCannotBeReadMakesNoKeyAndDoesNotFallBack) {
  Keychain keychain{.items = {{kSafeStorageService, "own"}, {kSharedSafeStorageService, "shared"}},
                    .unreadable = {kSafeStorageService}};
  EXPECT_EQ(keychain.Password(false), "");
  EXPECT_EQ(keychain.Password(true), "");
  EXPECT_EQ(keychain.items[kSafeStorageService], "own");
}

TEST(AuxSafeStorage, ACopyTheKeychainWillNotKeepStillGivesTheHomesKey) {
  Keychain keychain{.items = {{kSharedSafeStorageService, "the-homes-key"}}, .keeps = false};
  EXPECT_EQ(keychain.Password(false), "the-homes-key");
  // A new home whose key cannot be kept has no key: one that is gone at the
  // next launch would orphan what this launch encrypted.
  EXPECT_EQ(Keychain{.keeps = false}.Password(true), "");
}

TEST(AuxSafeStorage, AHomeIsOneThatMayHoldDataUntilTheBrowserSaysItIsNew) {
  EXPECT_FALSE(SafeStorageHomeIsNew());
  SetSafeStorageHomeIsNew(true);
  EXPECT_TRUE(SafeStorageHomeIsNew());
  SetSafeStorageHomeIsNew(false);
}

// A development home has its own item, named by its path, and never looks at
// the installed Aux's item or the shared one, even when they hold keys.
TEST(AuxSafeStorage, ADevelopmentHomeUsesOnlyItsOwnItem) {
  const std::string own = std::string(kDevelopmentSafeStorageService) + "/" + "/tmp/home-a";
  Keychain keychain{.items = {{kSafeStorageService, "installed"}, {kSharedSafeStorageService, "shared"}}};
  EXPECT_EQ(keychain.DevelopmentPassword("/tmp/home-a"), "new-key");
  EXPECT_EQ(keychain.items[own], "new-key");
  EXPECT_EQ(keychain.items[kSafeStorageService], "installed");
  EXPECT_EQ(keychain.looked_at, std::vector<std::string>{own});
  keychain.items[own] = "kept";
  EXPECT_EQ(keychain.DevelopmentPassword("/tmp/home-a"), "kept");
  EXPECT_EQ(keychain.DevelopmentPassword("/tmp/home-b"), "new-key");
}

TEST(AuxSafeStorage, ADevelopmentItemThatCannotBeReadOrHasNoHomeMakesNoKey) {
  const std::string own = std::string(kDevelopmentSafeStorageService) + "/" + "/tmp/home-a";
  Keychain keychain{.unreadable = {own}};
  EXPECT_EQ(keychain.DevelopmentPassword("/tmp/home-a"), "");
  EXPECT_EQ(keychain.DevelopmentPassword(""), "");
  EXPECT_TRUE(keychain.items.empty());
}

}  // namespace
}  // namespace aux
