// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#include "chrome/browser/extensions/api/messaging/aux_mac_launch_constraints.h"

#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>

#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/apple/foundation_util.h"
#include "base/apple/scoped_cftyperef.h"
#include "base/compiler_specific.h"
#include "base/containers/span.h"
#include "base/files/file_util.h"
#include "base/memory/stack_allocated.h"
#include "base/no_destructor.h"
#include "base/strings/sys_string_conversions.h"

namespace extensions {

namespace {

constexpr uint32_t kCsMagicLaunchConstraint = 0xfade8181U;
constexpr size_t kLaunchConstraintHeaderBytes = 8;
constexpr int kMaxDerDepth = 32;

// DER tags used by Apple's CoreEntitlements / LWCR binary encoding.
constexpr uint8_t kTagBool = 0x01;
constexpr uint8_t kTagInt = 0x02;
constexpr uint8_t kTagUtf8String = 0x0c;
constexpr uint8_t kTagSequence = 0x30;
constexpr uint8_t kTagLwcrRoot = 0x70;
constexpr uint8_t kTagLwcrDict = 0xb0;

// CoreEntitlements `$query` opcodes observed in Apple LWCR blobs.
constexpr int64_t kCeOpSelectKey = 1;
constexpr int64_t kCeOpMatchString = 2;
constexpr int64_t kCeOpMatchStringPrefix = 3;
constexpr int64_t kCeOpKeyPresent = 4;
constexpr int64_t kCeOpMatchBool = 5;

// Lives on the stack while one blob is parsed, never past it.
struct DerNode {
  STACK_ALLOCATED();

 public:
  uint8_t tag = 0;
  base::span<const uint8_t> payload;
};

// Reads one DER TLV node from `input`, advancing `input` past it.
std::optional<DerNode> ReadDerNode(base::span<const uint8_t>& input) {
  if (input.size() < 2) {
    return std::nullopt;
  }
  const uint8_t tag = input[0];
  const uint8_t len_byte = input[1];
  size_t header_len = 2;
  size_t length = 0;
  if ((len_byte & 0x80) == 0) {
    length = len_byte;
  } else {
    const size_t octets = len_byte & 0x7f;
    if (octets == 0 || octets > 4 || input.size() < 2 + octets) {
      return std::nullopt;
    }
    for (size_t i = 0; i < octets; ++i) {
      length = (length << 8) | input[2 + i];
    }
    header_len = 2 + octets;
  }
  if (input.size() - header_len < length) {
    return std::nullopt;
  }
  DerNode node{tag, input.subspan(header_len, length)};
  input = input.subspan(header_len + length);
  return node;
}

std::optional<std::string_view> AsUtf8(const DerNode& node) {
  if (node.tag != kTagUtf8String) {
    return std::nullopt;
  }
  return std::string_view(reinterpret_cast<const char*>(node.payload.data()),
                          node.payload.size());
}

std::optional<int64_t> AsInt64(const DerNode& node) {
  if (node.tag != kTagInt || node.payload.empty() || node.payload.size() > 8) {
    return std::nullopt;
  }
  int64_t value = (node.payload[0] & 0x80) ? -1 : 0;
  for (uint8_t byte : node.payload) {
    value = (value << 8) | byte;
  }
  return value;
}

std::optional<bool> AsBool(const DerNode& node) {
  if (node.tag != kTagBool || node.payload.size() != 1) {
    return std::nullopt;
  }
  return node.payload[0] != 0;
}

// Reads a `{ UTF8 key, DerNode value }` pair from a `kTagSequence` payload.
std::optional<std::pair<std::string_view, DerNode>> ReadKeyValuePair(
    base::span<const uint8_t> entry_payload) {
  auto key_node = ReadDerNode(entry_payload);
  auto val_node = ReadDerNode(entry_payload);
  if (!key_node || !val_node || !entry_payload.empty()) {
    return std::nullopt;
  }
  auto key = AsUtf8(*key_node);
  if (!key) {
    return std::nullopt;
  }
  return std::make_pair(*key, *val_node);
}

LaunchConstraintVerdict CombineAnd(LaunchConstraintVerdict a,
                                   LaunchConstraintVerdict b) {
  if (a == LaunchConstraintVerdict::kUnsatisfied ||
      b == LaunchConstraintVerdict::kUnsatisfied) {
    return LaunchConstraintVerdict::kUnsatisfied;
  }
  if (a == LaunchConstraintVerdict::kSatisfied &&
      b == LaunchConstraintVerdict::kSatisfied) {
    return LaunchConstraintVerdict::kSatisfied;
  }
  return LaunchConstraintVerdict::kIndeterminate;
}

LaunchConstraintVerdict CombineOr(LaunchConstraintVerdict a,
                                  LaunchConstraintVerdict b) {
  if (a == LaunchConstraintVerdict::kSatisfied ||
      b == LaunchConstraintVerdict::kSatisfied) {
    return LaunchConstraintVerdict::kSatisfied;
  }
  if (a == LaunchConstraintVerdict::kUnsatisfied &&
      b == LaunchConstraintVerdict::kUnsatisfied) {
    return LaunchConstraintVerdict::kUnsatisfied;
  }
  return LaunchConstraintVerdict::kIndeterminate;
}

LaunchConstraintVerdict EvaluateStringFact(std::string_view actual,
                                           const DerNode& constraint) {
  if (auto exact = AsUtf8(constraint)) {
    return actual == *exact ? LaunchConstraintVerdict::kSatisfied
                            : LaunchConstraintVerdict::kUnsatisfied;
  }
  if (constraint.tag != kTagLwcrDict) {
    return LaunchConstraintVerdict::kIndeterminate;
  }
  base::span<const uint8_t> cursor = constraint.payload;
  LaunchConstraintVerdict verdict = LaunchConstraintVerdict::kSatisfied;
  bool saw_entry = false;
  while (!cursor.empty()) {
    auto entry = ReadDerNode(cursor);
    if (!entry || entry->tag != kTagSequence) {
      return LaunchConstraintVerdict::kIndeterminate;
    }
    auto pair = ReadKeyValuePair(entry->payload);
    if (!pair) {
      return LaunchConstraintVerdict::kIndeterminate;
    }
    saw_entry = true;
    const auto& [op, val] = *pair;
    LaunchConstraintVerdict op_verdict = LaunchConstraintVerdict::kIndeterminate;
    if (op == "$in" && val.tag == kTagSequence) {
      base::span<const uint8_t> items = val.payload;
      op_verdict = LaunchConstraintVerdict::kUnsatisfied;
      while (!items.empty()) {
        auto item = ReadDerNode(items);
        auto candidate = item ? AsUtf8(*item) : std::nullopt;
        if (!candidate) {
          op_verdict = LaunchConstraintVerdict::kIndeterminate;
          break;
        }
        if (actual == *candidate) {
          op_verdict = LaunchConstraintVerdict::kSatisfied;
          break;
        }
      }
    } else if (op == "$prefix") {
      if (auto prefix = AsUtf8(val)) {
        op_verdict = actual.starts_with(*prefix)
                         ? LaunchConstraintVerdict::kSatisfied
                         : LaunchConstraintVerdict::kUnsatisfied;
      }
    }
    verdict = CombineAnd(verdict, op_verdict);
  }
  return saw_entry ? verdict : LaunchConstraintVerdict::kIndeterminate;
}

LaunchConstraintVerdict EvaluateIntFact(std::optional<int64_t> actual,
                                        const DerNode& constraint) {
  if (!actual) {
    return LaunchConstraintVerdict::kIndeterminate;
  }
  if (auto exact = AsInt64(constraint)) {
    return *actual == *exact ? LaunchConstraintVerdict::kSatisfied
                             : LaunchConstraintVerdict::kUnsatisfied;
  }
  if (constraint.tag != kTagLwcrDict) {
    return LaunchConstraintVerdict::kIndeterminate;
  }
  base::span<const uint8_t> cursor = constraint.payload;
  auto entry = ReadDerNode(cursor);
  if (!entry || !cursor.empty() || entry->tag != kTagSequence) {
    return LaunchConstraintVerdict::kIndeterminate;
  }
  auto pair = ReadKeyValuePair(entry->payload);
  if (!pair || pair->first != "$in" || pair->second.tag != kTagSequence) {
    return LaunchConstraintVerdict::kIndeterminate;
  }
  base::span<const uint8_t> items = pair->second.payload;
  while (!items.empty()) {
    auto item = ReadDerNode(items);
    auto candidate = item ? AsInt64(*item) : std::nullopt;
    if (!candidate) {
      return LaunchConstraintVerdict::kIndeterminate;
    }
    if (*actual == *candidate) {
      return LaunchConstraintVerdict::kSatisfied;
    }
  }
  return LaunchConstraintVerdict::kUnsatisfied;
}

LaunchConstraintVerdict EvaluateEntitlementsQuery(
    const DerNode& query_array,
    const ParentProcessCodeIdentity& parent) {
  if (query_array.tag != kTagSequence) {
    return LaunchConstraintVerdict::kIndeterminate;
  }
  base::span<const uint8_t> cursor = query_array.payload;
  std::optional<std::string> selected_key;
  bool matched_any_terminal = false;
  while (!cursor.empty()) {
    auto step_node = ReadDerNode(cursor);
    if (!step_node || step_node->tag != kTagSequence) {
      return LaunchConstraintVerdict::kIndeterminate;
    }
    base::span<const uint8_t> step = step_node->payload;
    auto op_node = ReadDerNode(step);
    auto opcode = op_node ? AsInt64(*op_node) : std::nullopt;
    if (!opcode) {
      return LaunchConstraintVerdict::kIndeterminate;
    }
    if (*opcode == kCeOpSelectKey) {
      auto key_node = ReadDerNode(step);
      auto key = key_node ? AsUtf8(*key_node) : std::nullopt;
      if (!key || !step.empty() || selected_key.has_value()) {
        return LaunchConstraintVerdict::kIndeterminate;
      }
      selected_key = std::string(*key);
    } else if (*opcode == kCeOpMatchBool) {
      auto val_node = ReadDerNode(step);
      auto expected = val_node ? AsBool(*val_node) : std::nullopt;
      if (!expected || !step.empty() || !selected_key) {
        return LaunchConstraintVerdict::kIndeterminate;
      }
      auto it = parent.bool_entitlements.find(*selected_key);
      const bool present_and_match =
          (it != parent.bool_entitlements.end() && it->second == *expected);
      if (!present_and_match) {
        return LaunchConstraintVerdict::kUnsatisfied;
      }
      matched_any_terminal = true;
    } else if (*opcode == kCeOpMatchString || *opcode == kCeOpMatchStringPrefix) {
      auto val_node = ReadDerNode(step);
      auto expected = val_node ? AsUtf8(*val_node) : std::nullopt;
      if (!expected || !step.empty() || !selected_key) {
        return LaunchConstraintVerdict::kIndeterminate;
      }
      auto it = parent.string_entitlements.find(*selected_key);
      if (it == parent.string_entitlements.end()) {
        return LaunchConstraintVerdict::kUnsatisfied;
      }
      const bool match = (*opcode == kCeOpMatchString)
                             ? (it->second == *expected)
                             : std::string_view(it->second).starts_with(*expected);
      if (!match) {
        return LaunchConstraintVerdict::kUnsatisfied;
      }
      matched_any_terminal = true;
    } else if (*opcode == kCeOpKeyPresent) {
      if (!selected_key) {
        return LaunchConstraintVerdict::kIndeterminate;
      }
      if (!parent.present_entitlements.contains(*selected_key) &&
          !parent.bool_entitlements.contains(*selected_key) &&
          !parent.string_entitlements.contains(*selected_key)) {
        return LaunchConstraintVerdict::kUnsatisfied;
      }
      matched_any_terminal = true;
    } else {
      return LaunchConstraintVerdict::kIndeterminate;
    }
  }
  return matched_any_terminal ? LaunchConstraintVerdict::kSatisfied
                              : LaunchConstraintVerdict::kIndeterminate;
}

LaunchConstraintVerdict EvaluateEntitlementsFact(
    const DerNode& constraint,
    const ParentProcessCodeIdentity& parent) {
  if (constraint.tag != kTagLwcrDict) {
    return LaunchConstraintVerdict::kIndeterminate;
  }
  base::span<const uint8_t> cursor = constraint.payload;
  LaunchConstraintVerdict verdict = LaunchConstraintVerdict::kSatisfied;
  bool saw_entry = false;
  while (!cursor.empty()) {
    auto entry = ReadDerNode(cursor);
    if (!entry || entry->tag != kTagSequence) {
      return LaunchConstraintVerdict::kIndeterminate;
    }
    auto pair = ReadKeyValuePair(entry->payload);
    if (!pair) {
      return LaunchConstraintVerdict::kIndeterminate;
    }
    saw_entry = true;
    if (pair->first == "$query") {
      verdict =
          CombineAnd(verdict, EvaluateEntitlementsQuery(pair->second, parent));
    } else {
      verdict = CombineAnd(verdict, LaunchConstraintVerdict::kIndeterminate);
    }
  }
  return saw_entry ? verdict : LaunchConstraintVerdict::kIndeterminate;
}

LaunchConstraintVerdict EvaluatePair(std::string_view key,
                                     const DerNode& value,
                                     const ParentProcessCodeIdentity& parent,
                                     int depth);

LaunchConstraintVerdict EvaluateDict(base::span<const uint8_t> dict_payload,
                                     const ParentProcessCodeIdentity& parent,
                                     bool is_or,
                                     int depth) {
  if (depth > kMaxDerDepth) {
    return LaunchConstraintVerdict::kIndeterminate;
  }
  LaunchConstraintVerdict verdict = is_or ? LaunchConstraintVerdict::kUnsatisfied
                                          : LaunchConstraintVerdict::kSatisfied;
  bool saw_entry = false;
  while (!dict_payload.empty()) {
    auto entry = ReadDerNode(dict_payload);
    if (!entry || entry->tag != kTagSequence) {
      return LaunchConstraintVerdict::kIndeterminate;
    }
    auto pair = ReadKeyValuePair(entry->payload);
    if (!pair) {
      return LaunchConstraintVerdict::kIndeterminate;
    }
    saw_entry = true;
    const auto child = EvaluatePair(pair->first, pair->second, parent, depth + 1);
    verdict = is_or ? CombineOr(verdict, child) : CombineAnd(verdict, child);
  }
  return saw_entry ? verdict : LaunchConstraintVerdict::kIndeterminate;
}

LaunchConstraintVerdict EvaluateArray(base::span<const uint8_t> array_payload,
                                      const ParentProcessCodeIdentity& parent,
                                      bool is_or,
                                      int depth) {
  if (depth > kMaxDerDepth) {
    return LaunchConstraintVerdict::kIndeterminate;
  }
  LaunchConstraintVerdict verdict = is_or ? LaunchConstraintVerdict::kUnsatisfied
                                          : LaunchConstraintVerdict::kSatisfied;
  bool saw_entry = false;
  while (!array_payload.empty()) {
    auto item = ReadDerNode(array_payload);
    if (!item || item->tag != kTagSequence) {
      return LaunchConstraintVerdict::kIndeterminate;
    }
    auto pair = ReadKeyValuePair(item->payload);
    if (!pair) {
      return LaunchConstraintVerdict::kIndeterminate;
    }
    saw_entry = true;
    const auto child = EvaluatePair(pair->first, pair->second, parent, depth + 1);
    verdict = is_or ? CombineOr(verdict, child) : CombineAnd(verdict, child);
  }
  return saw_entry ? verdict : LaunchConstraintVerdict::kIndeterminate;
}

LaunchConstraintVerdict EvaluatePair(std::string_view key,
                                     const DerNode& value,
                                     const ParentProcessCodeIdentity& parent,
                                     int depth) {
  if (depth > kMaxDerDepth) {
    return LaunchConstraintVerdict::kIndeterminate;
  }
  if (key == "$and" && value.tag == kTagLwcrDict) {
    return EvaluateDict(value.payload, parent, /*is_or=*/false, depth + 1);
  }
  if (key == "$or" && value.tag == kTagLwcrDict) {
    return EvaluateDict(value.payload, parent, /*is_or=*/true, depth + 1);
  }
  if (key == "$and-array" && value.tag == kTagSequence) {
    return EvaluateArray(value.payload, parent, /*is_or=*/false, depth + 1);
  }
  if (key == "$or-array" && value.tag == kTagSequence) {
    return EvaluateArray(value.payload, parent, /*is_or=*/true, depth + 1);
  }
  if (key == "signing-identifier") {
    return EvaluateStringFact(parent.signing_identifier, value);
  }
  if (key == "team-identifier") {
    return EvaluateStringFact(parent.team_identifier, value);
  }
  if (key == "validation-category") {
    return EvaluateIntFact(parent.validation_category, value);
  }
  if (key == "entitlements") {
    return EvaluateEntitlementsFact(value, parent);
  }
  return LaunchConstraintVerdict::kIndeterminate;
}

void CopyEntitlementsCallback(const void* key, const void* value, void* ctx) {
  if (!key || !value || CFGetTypeID(key) != CFStringGetTypeID()) {
    return;
  }
  auto* identity = static_cast<ParentProcessCodeIdentity*>(ctx);
  const std::string key_str =
      base::SysCFStringRefToUTF8(static_cast<CFStringRef>(key));
  identity->present_entitlements.insert(key_str);
  const CFTypeID value_type = CFGetTypeID(value);
  if (value_type == CFBooleanGetTypeID()) {
    identity->bool_entitlements[key_str] =
        CFBooleanGetValue(static_cast<CFBooleanRef>(value));
  } else if (value_type == CFStringGetTypeID()) {
    identity->string_entitlements[key_str] =
        base::SysCFStringRefToUTF8(static_cast<CFStringRef>(value));
  }
}

std::optional<ParentProcessCodeIdentity> CaptureCurrentProcessIdentity() {
  base::apple::ScopedCFTypeRef<SecCodeRef> self_code;
  if (SecCodeCopySelf(kSecCSDefaultFlags, self_code.InitializeInto()) !=
          errSecSuccess ||
      !self_code) {
    return std::nullopt;
  }
  base::apple::ScopedCFTypeRef<CFDictionaryRef> info;
  const SecCSFlags flags =
      static_cast<SecCSFlags>(kSecCSSigningInformation |
                              kSecCSRequirementInformation |
                              kSecCSInternalInformation);
  if (SecCodeCopySigningInformation(self_code.get(), flags,
                                    info.InitializeInto()) != errSecSuccess ||
      !info) {
    return std::nullopt;
  }
  ParentProcessCodeIdentity identity;
  if (CFStringRef id = base::apple::GetValueFromDictionary<CFStringRef>(
          info.get(), kSecCodeInfoIdentifier)) {
    identity.signing_identifier = base::SysCFStringRefToUTF8(id);
  }
  if (CFStringRef team = base::apple::GetValueFromDictionary<CFStringRef>(
          info.get(), kSecCodeInfoTeamIdentifier)) {
    identity.team_identifier = base::SysCFStringRefToUTF8(team);
  }
  if (CFNumberRef category = base::apple::GetValueFromDictionary<CFNumberRef>(
          info.get(), CFSTR("ValidationCategory"))) {
    int64_t val = 0;
    if (CFNumberGetValue(category, kCFNumberSInt64Type, &val)) {
      identity.validation_category = val;
    }
  }
  if (CFDictionaryRef entitlements =
          base::apple::GetValueFromDictionary<CFDictionaryRef>(
              info.get(), kSecCodeInfoEntitlementsDict)) {
    CFDictionaryApplyFunction(entitlements, &CopyEntitlementsCallback,
                              &identity);
  }
  return identity;
}

const std::optional<ParentProcessCodeIdentity>& CachedCurrentProcessIdentity() {
  static const base::NoDestructor<std::optional<ParentProcessCodeIdentity>>
      identity(CaptureCurrentProcessIdentity());
  return *identity;
}

}  // namespace

ParentProcessCodeIdentity::ParentProcessCodeIdentity() = default;
ParentProcessCodeIdentity::ParentProcessCodeIdentity(
    const ParentProcessCodeIdentity&) = default;
ParentProcessCodeIdentity& ParentProcessCodeIdentity::operator=(
    const ParentProcessCodeIdentity&) = default;
ParentProcessCodeIdentity::ParentProcessCodeIdentity(
    ParentProcessCodeIdentity&&) noexcept = default;
ParentProcessCodeIdentity& ParentProcessCodeIdentity::operator=(
    ParentProcessCodeIdentity&&) noexcept = default;
ParentProcessCodeIdentity::~ParentProcessCodeIdentity() = default;

LaunchConstraintVerdict EvaluateParentLaunchConstraintBlob(
    base::span<const uint8_t> blob,
    const ParentProcessCodeIdentity& parent) {
  if (blob.size() < kLaunchConstraintHeaderBytes) {
    return LaunchConstraintVerdict::kIndeterminate;
  }
  const uint32_t magic = (uint32_t{blob[0]} << 24) | (uint32_t{blob[1]} << 16) |
                         (uint32_t{blob[2]} << 8) | uint32_t{blob[3]};
  const uint32_t declared_length =
      (uint32_t{blob[4]} << 24) | (uint32_t{blob[5]} << 16) |
      (uint32_t{blob[6]} << 8) | uint32_t{blob[7]};
  if (magic != kCsMagicLaunchConstraint || declared_length != blob.size()) {
    return LaunchConstraintVerdict::kIndeterminate;
  }

  base::span<const uint8_t> body = blob.subspan(kLaunchConstraintHeaderBytes);
  auto root = ReadDerNode(body);
  if (!root || !body.empty() || root->tag != kTagLwcrRoot) {
    return LaunchConstraintVerdict::kIndeterminate;
  }

  base::span<const uint8_t> root_cursor = root->payload;
  auto version_node = ReadDerNode(root_cursor);
  auto top_dict = ReadDerNode(root_cursor);
  if (!version_node || !AsInt64(*version_node) || !top_dict ||
      top_dict->tag != kTagLwcrDict || !root_cursor.empty()) {
    return LaunchConstraintVerdict::kIndeterminate;
  }

  base::span<const uint8_t> top_cursor = top_dict->payload;
  while (!top_cursor.empty()) {
    auto entry = ReadDerNode(top_cursor);
    if (!entry || entry->tag != kTagSequence) {
      return LaunchConstraintVerdict::kIndeterminate;
    }
    auto pair = ReadKeyValuePair(entry->payload);
    if (!pair) {
      return LaunchConstraintVerdict::kIndeterminate;
    }
    if (pair->first == "reqs") {
      if (pair->second.tag != kTagLwcrDict) {
        return LaunchConstraintVerdict::kIndeterminate;
      }
      return EvaluateDict(pair->second.payload, parent, /*is_or=*/false, 0);
    }
  }
  return LaunchConstraintVerdict::kIndeterminate;
}

LaunchConstraintVerdict EvaluateParentLaunchConstraintForFile(
    const base::FilePath& executable_path,
    const ParentProcessCodeIdentity& parent) {
  base::FilePath canonical;
  const base::FilePath target =
      base::NormalizeFilePath(executable_path, &canonical) ? canonical
                                                           : executable_path;
  base::apple::ScopedCFTypeRef<CFURLRef> url(
      CFURLCreateFromFileSystemRepresentation(
          kCFAllocatorDefault,
          reinterpret_cast<const UInt8*>(target.value().c_str()),
          static_cast<CFIndex>(target.value().size()), false));
  if (!url) {
    return LaunchConstraintVerdict::kIndeterminate;
  }
  base::apple::ScopedCFTypeRef<SecStaticCodeRef> code;
  if (SecStaticCodeCreateWithPath(url.get(), kSecCSDefaultFlags,
                                  code.InitializeInto()) != errSecSuccess ||
      !code) {
    // Unsigned scripts or non-Mach-O executables have no AMFI launch constraints.
    return LaunchConstraintVerdict::kSatisfied;
  }
  base::apple::ScopedCFTypeRef<CFDictionaryRef> info;
  const OSStatus info_status = SecCodeCopySigningInformation(
      code.get(), kSecCSInternalInformation, info.InitializeInto());
  if (info_status == errSecCSUnsigned) {
    return LaunchConstraintVerdict::kSatisfied;
  }
  if (info_status != errSecSuccess || !info) {
    return LaunchConstraintVerdict::kIndeterminate;
  }
  CFDataRef parent_constraint = base::apple::GetValueFromDictionary<CFDataRef>(
      info.get(), CFSTR("LaunchConstraints-parent"));
  if (!parent_constraint) {
    return LaunchConstraintVerdict::kSatisfied;
  }
  const CFIndex length = CFDataGetLength(parent_constraint);
  if (length <= 0) {
    return LaunchConstraintVerdict::kIndeterminate;
  }
  const auto bytes = UNSAFE_TODO(base::span<const uint8_t>(
      CFDataGetBytePtr(parent_constraint), static_cast<size_t>(length)));
  return EvaluateParentLaunchConstraintBlob(bytes, parent);
}

bool IsParentLaunchConstraintUnsatisfiedForCurrentProcess(
    const base::FilePath& executable_path) {
  const auto& identity = CachedCurrentProcessIdentity();
  if (!identity) {
    return false;
  }
  return EvaluateParentLaunchConstraintForFile(executable_path, *identity) ==
         LaunchConstraintVerdict::kUnsatisfied;
}

}  // namespace extensions
