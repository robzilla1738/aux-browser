// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#include "net/base/dns_canonical_name_receipt.h"

#include <utility>
namespace net {
base::DictValue DnsCanonicalNamesToValue(
    const DnsCanonicalNamesByAddress& names) {
  base::DictValue result;
  for (const auto& [address, owners] : names) {
    base::ListValue values;
    for (const auto& owner : owners) {
      values.Append(owner);
    }
    result.Set(address.ToString(), std::move(values));
  }
  return result;
}
std::optional<DnsCanonicalNamesByAddress> DnsCanonicalNamesFromValue(
    const base::DictValue& value) {
  if (value.size() > 1024) {
    return std::nullopt;
  }
  DnsCanonicalNamesByAddress result;
  for (const auto [literal, owners_value] : value) {
    IPAddress address;
    const auto* owners = owners_value.GetIfList();
    if (!address.AssignFromIPLiteral(literal) ||
        (!address.IsIPv4() && !address.IsIPv6()) || !owners ||
        owners->empty() || owners->size() > 128) {
      return std::nullopt;
    }
    for (const auto& owner_value : *owners) {
      const auto* owner = owner_value.GetIfString();
      if (!owner) {
        return std::nullopt;
      }
      const auto canonical = CanonicalReceiptHost(*owner);
      if (!canonical || *canonical != *owner) {
        return std::nullopt;
      }
      result[address].insert(*canonical);
    }
  }
  return result;
}
}  // namespace net
