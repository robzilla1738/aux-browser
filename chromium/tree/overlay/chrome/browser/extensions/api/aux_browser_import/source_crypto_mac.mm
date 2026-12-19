// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_import/source_crypto.h"

#import <AppKit/AppKit.h>
#import <CommonCrypto/CommonCryptor.h>
#import <CommonCrypto/CommonKeyDerivation.h>
#import <Foundation/Foundation.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <Security/Security.h>

#include <array>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/apple/bridging.h"
#include "base/apple/foundation_util.h"
#include "base/apple/scoped_cftyperef.h"
#include "base/containers/span.h"
#include "crypto/apple/keychain_v2.h"
#include "third_party/boringssl/src/include/openssl/mem.h"

namespace aux_import {
namespace {

struct KeychainDescriptor {
  std::string_view source;
  const char* service;
  const char* account;  // nullptr means service-only lookup via SecItemCopyMatching.
};

constexpr KeychainDescriptor kKeychainDescriptors[] = {
    {"chrome", "Chrome Safe Storage", "Chrome"},
    {"brave", "Brave Safe Storage", "Brave"},
    {"arc", "Arc Safe Storage", "Arc"},
    {"dia", "Dia Safe Storage", "Dia"},
    {"aside", "Aside Safe Storage", "Aside"},
    {"comet", "Comet Safe Storage", "Comet"},
    {"helium", "Helium Storage Key", "Helium"},
    {"edge", "Microsoft Edge Safe Storage", nullptr},
    {"vivaldi", "Vivaldi Safe Storage", "Vivaldi"},
    {"opera", "Opera Safe Storage", "Opera"},
    {"chromium", "Chromium Safe Storage", "Chromium"},
};

const KeychainDescriptor* FindKeychainDescriptor(std::string_view source) {
  for (const auto& entry : kKeychainDescriptors) {
    if (entry.source == source) {
      return &entry;
    }
  }
  return nullptr;
}

struct AppDescriptor {
  std::string_view source;
  std::array<std::string_view, 2> bundle_ids;
  std::array<std::string_view, 2> app_names;
};

constexpr AppDescriptor kAppDescriptors[] = {
    {"chrome", {"com.google.Chrome"}, {"Google Chrome.app"}},
    {"brave", {"com.brave.Browser"}, {"Brave Browser.app"}},
    {"arc", {"company.thebrowser.Browser"}, {"Arc.app"}},
    {"dia", {"company.thebrowser.dia"}, {"Dia.app"}},
    {"aside", {"at.studio.AsideBrowser"}, {"Aside.app"}},
    {"atlas", {"com.openai.atlas"}, {"ChatGPT Atlas.app"}},
    {"comet", {"ai.perplexity.comet"}, {"Comet.app"}},
    {"helium", {"net.imput.helium"}, {"Helium.app"}},
    {"edge", {"com.microsoft.edgemac"}, {"Microsoft Edge.app"}},
    {"vivaldi", {"com.vivaldi.Vivaldi"}, {"Vivaldi.app"}},
    {"opera", {"com.operasoftware.Opera"}, {"Opera.app"}},
    {"chromium", {"org.chromium.Chromium"}, {"Chromium.app"}},
    {"firefox", {"org.mozilla.firefox"}, {"Firefox.app"}},
    {"zen", {"app.zen-browser.zen"}, {"Zen.app"}},
    {"safari", {"com.apple.Safari"}, {"Safari.app"}},
    {"orion", {"com.kagi.kagimacOS"}, {"Orion.app"}},
};

const AppDescriptor* FindAppDescriptor(std::string_view source) {
  for (const auto& entry : kAppDescriptors) {
    if (entry.source == source) {
      return &entry;
    }
  }
  return nullptr;
}

bool MatchesBundleId(NSString* app_path, const AppDescriptor& desc) {
  NSBundle* bundle = [NSBundle bundleWithPath:app_path];
  NSString* bid = [bundle bundleIdentifier];
  if (!bid) {
    NSString* plist_path = [app_path stringByAppendingPathComponent:@"Contents/Info.plist"];
    NSDictionary* info = [NSDictionary dictionaryWithContentsOfFile:plist_path];
    if ([info isKindOfClass:[NSDictionary class]]) {
      id value = info[@"CFBundleIdentifier"];
      if ([value isKindOfClass:[NSString class]]) {
        bid = value;
      }
    }
  }
  if (!bid || [bid length] == 0) {
    return false;
  }
  for (std::string_view expected_id : desc.bundle_ids) {
    if (expected_id.empty()) {
      continue;
    }
    NSString* expected = [[NSString alloc] initWithBytes:expected_id.data()
                                                  length:expected_id.size()
                                                encoding:NSUTF8StringEncoding];
    if ([bid isEqualToString:expected]) {
      return true;
    }
  }
  return false;
}

NSString* FindInstalledAppPath(std::string_view source) {
  const AppDescriptor* desc = FindAppDescriptor(source);
  if (!desc) {
    return nil;
  }
  NSFileManager* fm = [NSFileManager defaultManager];
  NSArray<NSString*>* roots = @[
    @"/Applications",
    [NSHomeDirectory() stringByAppendingPathComponent:@"Applications"],
    @"/System/Applications",
  ];
  for (NSString* root in roots) {
    for (std::string_view raw_name : desc->app_names) {
      if (raw_name.empty()) {
        continue;
      }
      NSString* name = [[NSString alloc] initWithBytes:raw_name.data()
                                                length:raw_name.size()
                                              encoding:NSUTF8StringEncoding];
      NSString* path = [root stringByAppendingPathComponent:name];
      BOOL is_dir = NO;
      if ([fm fileExistsAtPath:path isDirectory:&is_dir] && is_dir &&
          MatchesBundleId(path, *desc)) {
        return path;
      }
    }
  }
  return nil;
}

std::optional<std::vector<uint8_t>> CopyServiceOnlySecret(const char* service,
                                                          OSStatus* status_out) {
  @autoreleasepool {
    LAContext* context = [[LAContext alloc] init];
    context.interactionNotAllowed = NO;
    NSDictionary* query = @{
      (__bridge id)kSecClass : (__bridge id)kSecClassGenericPassword,
      (__bridge id)kSecAttrService : [NSString stringWithUTF8String:service],
      (__bridge id)kSecReturnData : (__bridge id)kCFBooleanTrue,
      (__bridge id)kSecMatchLimit : (__bridge id)kSecMatchLimitOne,
      (__bridge id)kSecUseAuthenticationContext : context,
    };
    base::apple::ScopedCFTypeRef<CFTypeRef> result;
    const OSStatus status = SecItemCopyMatching(
        (__bridge CFDictionaryRef)query, result.InitializeInto());
    if (status_out) {
      *status_out = status;
    }
    if (status != errSecSuccess || !result ||
        CFGetTypeID(result.get()) != CFDataGetTypeID()) {
      return std::nullopt;
    }
    CFDataRef data = static_cast<CFDataRef>(result.get());
    const CFIndex length = CFDataGetLength(data);
    if (length < 0) {
      return std::nullopt;
    }
    const base::span<const uint8_t> bytes = base::apple::CFDataToSpan(data);
    return std::vector<uint8_t>(bytes.begin(), bytes.end());
  }
}

}  // namespace

SourceKey::~SourceKey() {
  ClearSourceKey(*this);
}

void ClearSourceKey(SourceKey& key) {
  OPENSSL_cleanse(key.data(), key.size());
}

bool SupportsSourceKey(std::string_view source) {
  return FindKeychainDescriptor(source) != nullptr;
}

bool InstalledSourceApplication(std::string_view source) {
  @autoreleasepool {
    return FindInstalledAppPath(source) != nil;
  }
}

std::string SourceApplicationIcon(std::string_view source) {
  @autoreleasepool {
    NSString* app_path = FindInstalledAppPath(source);
    if (!app_path) {
      return {};
    }
    NSImage* icon = [[NSWorkspace sharedWorkspace] iconForFile:app_path];
    if (!icon) {
      return {};
    }
    constexpr NSInteger kSize = 256;
    NSBitmapImageRep* rep = [[NSBitmapImageRep alloc]
        initWithBitmapDataPlanes:nil
                      pixelsWide:kSize
                      pixelsHigh:kSize
                   bitsPerSample:8
                 samplesPerPixel:4
                        hasAlpha:YES
                        isPlanar:NO
                  colorSpaceName:NSCalibratedRGBColorSpace
                     bytesPerRow:0
                    bitsPerPixel:0];
    if (!rep) {
      return {};
    }
    [NSGraphicsContext saveGraphicsState];
    NSGraphicsContext* ctx = [NSGraphicsContext graphicsContextWithBitmapImageRep:rep];
    if (!ctx) {
      [NSGraphicsContext restoreGraphicsState];
      return {};
    }
    [NSGraphicsContext setCurrentContext:ctx];
    [icon drawInRect:NSMakeRect(0, 0, kSize, kSize)
            fromRect:NSZeroRect
           operation:NSCompositingOperationCopy
            fraction:1.0];
    [NSGraphicsContext restoreGraphicsState];
    NSData* png = [rep representationUsingType:NSBitmapImageFileTypePNG
                                    properties:@{}];
    if (!png || [png length] == 0) {
      return {};
    }
    NSString* encoded = [png base64EncodedStringWithOptions:0];
    if (!encoded) {
      return {};
    }
    NSString* data_url = [@"data:image/png;base64," stringByAppendingString:encoded];
    return std::string([data_url UTF8String]);
  }
}

std::optional<CapturedSourcePassword> CaptureSourcePassword(
    std::string_view source) {
  const KeychainDescriptor* desc = FindKeychainDescriptor(source);
  if (!desc || !desc->account) {
    return std::nullopt;
  }
  auto result = crypto::apple::KeychainV2::GetInstance().FindGenericPassword(
      desc->service, desc->account);
  if (!result.has_value()) {
    return std::nullopt;
  }
  return CapturedSourcePassword(std::move(*result));
}

std::optional<SourceKey> AuthorizeSourceKey(std::string_view source,
                                            std::string& error) {
  const KeychainDescriptor* desc = FindKeychainDescriptor(source);
  if (!desc) {
    error = "Source Safe Storage format is not supported";
    return std::nullopt;
  }
  std::vector<uint8_t> secret;
  if (desc->account) {
    auto result = crypto::apple::KeychainV2::GetInstance().FindGenericPassword(
        desc->service, desc->account);
    if (!result.has_value()) {
      error =
          "Source Safe Storage permission was denied or its credential is "
          "unavailable";
      return std::nullopt;
    }
    secret = std::move(*result);
  } else {
    OSStatus status = errSecSuccess;
    auto copied = CopyServiceOnlySecret(desc->service, &status);
    if (!copied.has_value()) {
      error =
          "Source Safe Storage permission was denied or its credential is "
          "unavailable";
      return std::nullopt;
    }
    secret = std::move(*copied);
  }
  constexpr size_t kMaxSecretSize = 4096;
  if (secret.empty() || secret.size() > kMaxSecretSize) {
    OPENSSL_cleanse(secret.data(), secret.size());
    error = "Source Safe Storage credential is invalid";
    return std::nullopt;
  }
  SourceKey key = DeriveSourceKey(std::string_view(
      reinterpret_cast<const char*>(secret.data()), secret.size()));
  OPENSSL_cleanse(secret.data(), secret.size());
  return key;
}

SourceKey DeriveSourceKey(std::string_view password) {
  static constexpr char kSalt[] = "saltysalt";
  static constexpr unsigned int kIterations = 1003;
  SourceKey key{};
  CCKeyDerivationPBKDF(kCCPBKDF2, password.data(), password.size(),
                       reinterpret_cast<const uint8_t*>(kSalt),
                       sizeof(kSalt) - 1, kCCPRFHmacAlgSHA1, kIterations,
                       key.data(), key.size());
  return key;
}

std::optional<std::string> DecryptSourceValue(std::string_view ciphertext,
                                              const SourceKey& key) {
  if (ciphertext.size() <= 3 || ciphertext.substr(0, 3) != "v10") {
    return std::nullopt;
  }
  const std::string_view body = ciphertext.substr(3);
  if (body.size() < kCCBlockSizeAES128 ||
      (body.size() % kCCBlockSizeAES128) != 0) {
    return std::nullopt;
  }
  std::array<unsigned char, kCCBlockSizeAES128> iv;
  iv.fill(' ');
  std::string out(body.size() + kCCBlockSizeAES128, '\0');
  size_t out_size = 0;
  const CCCryptorStatus status = CCCrypt(
      kCCDecrypt, kCCAlgorithmAES, kCCOptionPKCS7Padding, key.data(),
      key.size(), iv.data(), body.data(), body.size(), out.data(), out.size(),
      &out_size);
  if (status != kCCSuccess) {
    OPENSSL_cleanse(out.data(), out.size());
    return std::nullopt;
  }
  out.resize(out_size);
  return out;
}

}  // namespace aux_import
