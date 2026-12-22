// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "components/aux_adblock/engine.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <limits>
#include <map>
#include <optional>
#include <set>
#include <tuple>
#include <utility>

#include "base/compiler_specific.h"
#include "base/containers/span.h"
#include "base/files/file.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/files/important_file_writer.h"
#include "base/files/memory_mapped_file.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/no_destructor.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_split.h"
#include "base/strings/string_util.h"
#include "base/strings/string_view_util.h"
#include "base/synchronization/lock.h"
#include "build/build_config.h"
#include "components/aux_adblock/compiled_filters_generated.h"
#include "crypto/hash.h"
#include "net/base/ip_address.h"
#include "third_party/abseil-cpp/absl/container/flat_hash_map.h"
#include "third_party/abseil-cpp/absl/container/inlined_vector.h"
#include "third_party/re2/src/re2/re2.h"

#if BUILDFLAG(IS_POSIX)
#include <fcntl.h>
#include <sys/stat.h>

#include "base/posix/eintr_wrapper.h"
#endif

namespace aux_adblock {
namespace {

using CosmeticKey =
    std::tuple<std::string_view, std::string_view, std::string_view>;

// Bit layout for cache::NetworkRuleRow::flags().
constexpr uint16_t kRuleException = 1u << 0;
constexpr uint16_t kRuleImportant = 1u << 1;
constexpr uint16_t kRuleMatchCase = 1u << 2;
constexpr uint16_t kRulePureHost = 1u << 3;
constexpr uint16_t kRuleByHost = 1u << 4;
constexpr uint16_t kRuleAnchorEnd = 1u << 5;
constexpr uint16_t kRuleHasThirdParty = 1u << 6;
constexpr uint16_t kRuleThirdParty = 1u << 7;
constexpr uint16_t kRuleInHostBucket = 1u << 8;
constexpr uint16_t kRuleAnchorShift = 9;
constexpr uint16_t kRuleAnchorMask = 0x3u << kRuleAnchorShift;
constexpr uint16_t kRuleHasMethod = 1u << 11;
constexpr uint16_t kRuleHasDomains = 1u << 12;
constexpr uint16_t kRuleHasRegex = 1u << 13;
constexpr uint16_t kAllValidRuleFlags = (1u << 14) - 1;

constexpr std::array<std::string_view, 4> kCosmeticOps = {
    "", ":has-text(", ":matches-attr(", ":matches-css("};

constexpr size_t kMaxGenericCosmeticSelectors = 10000;
constexpr size_t kMaxCosmeticProcedural = 1000;

// Limits across every source of one engine. A rule past one is counted for
// its source as over the limit, never as a line that failed to parse.
// Sized on lists shaped like EasyList, EasyPrivacy and an annoyances list
// together (132,000 network rules, 78,000 cosmetic). Only a /regex/ rule
// compiles a program; every other pattern is matched from its own text.
// Profiles with the same lists share one engine.
constexpr size_t kMaxNetworkRules = 500000;
constexpr size_t kMaxCosmeticRules = 300000;
// Estimated from each /regex/ rule's program size.
constexpr size_t kMaxCompiledBytes = 128 * 1024 * 1024;
// Advance this version whenever accepted syntax, precedence or the cached
// representation changes. A cache is always bound to the exact source bytes.
constexpr uint32_t kFilterCacheVersion = 4;
constexpr size_t kMaxFilterCacheBytes = 64 * 1024 * 1024;

std::string_view StrView(const flatbuffers::String* value) {
  return value ? value->string_view() : std::string_view();
}

std::string_view BytePoolView(const flatbuffers::Vector<uint8_t>* pool) {
  // SAFETY: FlatBuffers Verifier bounds-checks `pool->data()` for `pool->size()`
  // bytes within the immutable backing buffer.
  return base::as_string_view(
      UNSAFE_BUFFERS(base::span<const uint8_t>(pool->data(), pool->size())));
}

std::string_view RuleText(std::string_view pool,
                          const cache::NetworkRuleRow* row) {
  return pool.substr(row->text_offset(), row->text_size());
}

std::string_view CosmeticSelector(std::string_view pool,
                                  const cache::CosmeticRuleRow* row) {
  return pool.substr(row->selector_offset(), row->selector_size());
}

std::string_view CosmeticOp(const cache::CosmeticRuleRow* row) {
  return kCosmeticOps[row->op_kind()];
}

std::string_view CosmeticValue(std::string_view pool,
                               const cache::CosmeticRuleRow* row) {
  return pool.substr(row->value_offset(), row->value_size());
}

CosmeticKey KeyOf(std::string_view pool, const cache::CosmeticRuleRow* row) {
  return {CosmeticSelector(pool, row), CosmeticOp(row),
          CosmeticValue(pool, row)};
}

// Deterministic 32-bit hash for static FlatBuffer hash tables.
uint32_t HashKey(std::string_view key) {
  uint64_t h = 0xcbf29ce484222325ull;
  for (unsigned char c : key) {
    h ^= c;
    h *= 0x100000001b3ull;
  }
  h ^= h >> 33;
  h *= 0xff51afd7ed558ccdull;
  h ^= h >> 33;
  return static_cast<uint32_t>(h);
}

bool DomainMatches(std::string_view host, std::string_view domain) {
  return host == domain || (host.size() > domain.size() &&
                            host[host.size() - domain.size() - 1] == '.' &&
                            base::EndsWith(host, domain));
}

bool AppliesVector(
    const flatbuffers::Vector<flatbuffers::Offset<flatbuffers::String>>*
        domains,
    std::string_view host) {
  if (!domains || domains->empty()) {
    return true;
  }
  bool positive = false, matched = false;
  for (const auto* entry : *domains) {
    const std::string_view domain = entry->string_view();
    if (domain.starts_with('~')) {
      if (DomainMatches(host, domain.substr(1))) {
        return false;
      }
    } else {
      positive = true;
      matched |= DomainMatches(host, domain);
    }
  }
  return !positive || matched;
}

bool AppliesCosmetic(
    const flatbuffers::Vector<flatbuffers::Offset<flatbuffers::String>>*
        domains_pool,
    const cache::CosmeticRuleRow* row,
    std::string_view host) {
  const uint16_t count = row->domains_count();
  if (count == 0) {
    return true;
  }
  bool positive = false, matched = false;
  const uint32_t begin = row->domains_begin();
  for (uint32_t i = 0; i < count; ++i) {
    const std::string_view domain = domains_pool->Get(begin + i)->string_view();
    if (domain.starts_with('~')) {
      if (DomainMatches(host, domain.substr(1))) {
        return false;
      }
    } else {
      positive = true;
      matched |= DomainMatches(host, domain);
    }
  }
  return !positive || matched;
}

bool SafeSelector(std::string_view selector) {
  return !selector.empty() && selector.size() <= 2048 &&
         selector.find('{') == selector.npos &&
         selector.find('}') == selector.npos &&
         selector.find('\0') == selector.npos;
}

// The prebuilt sheet skips the renderer's per-selector check, so this mirrors
// IsSafeCssSelector in renderer_observer.cc exactly (keep the two in step):
// one unbalanced quote, paren or bracket, or a trailing backslash, would
// swallow every later rule in the sheet.
bool SafeSheetSelector(std::string_view selector) {
  selector = base::TrimWhitespaceASCII(selector, base::TRIM_ALL);
  if (selector.empty() || selector.size() > 2048 || selector[0] == '@') {
    return false;
  }
  char quote = 0;
  int parens = 0;
  int brackets = 0;
  for (size_t i = 0; i < selector.size(); ++i) {
    const char c = selector[i];
    if (c == '\0' || c == '\r' || c == '\n') {
      return false;
    }
    if (quote) {
      if (c == '\\') {
        if (++i >= selector.size() || selector[i] == '\0' ||
            selector[i] == '\r' || selector[i] == '\n') {
          return false;
        }
        continue;
      }
      if (c == quote) {
        quote = 0;
      }
      continue;
    }
    if (c == '\\') {
      if (++i >= selector.size() || selector[i] == '\0' ||
          selector[i] == '\r' || selector[i] == '\n') {
        return false;
      }
      continue;
    }
    if (c == '"' || c == '\'') {
      quote = c;
    } else if (c == '{' || c == '}' || c == ';') {
      return false;
    } else if ((c == '/' && i + 1 < selector.size() &&
                selector[i + 1] == '*') ||
               (c == '*' && i + 1 < selector.size() &&
                selector[i + 1] == '/')) {
      return false;
    } else if (c == '(') {
      ++parens;
    } else if (c == ')') {
      if (--parens < 0) {
        return false;
      }
    } else if (c == '[') {
      ++brackets;
    } else if (c == ']') {
      if (--brackets < 0) {
        return false;
      }
    }
  }
  return quote == 0 && parens == 0 && brackets == 0;
}

bool ExtractGenericCosmeticTokenSpan(std::string_view orig_selector,
                                     bool* out_is_id,
                                     uint16_t* out_begin,
                                     uint16_t* out_size);

// Whether `text`, from after a '$', starts with an option: a name, then its
// value, the next option or the end.
bool StartsWithOption(std::string_view text) {
  if (text.starts_with('~')) {
    text.remove_prefix(1);
  }
  const size_t end =
      text.find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789-_");
  return end == text.npos ? !text.empty()
                          : end > 0 && (text[end] == ',' || text[end] == '=');
}

// Where a network rule's '$' and options begin, or npos when it has none. They
// follow the last '$', unless that one is inside a value: ipaddress=/^64\.120$/
// and header=etag:/"$/ hold '$' and slashes of their own. A rule that starts
// and ends with a slash reads as an expression, and options left in one bring
// their '|' in as alternatives that match almost any address, so there they
// follow the first '$' that an option comes after, whether the pattern before
// it is an expression or a path.
size_t OptionsStart(std::string_view rule) {
  const size_t last = rule.rfind('$');
  if (!rule.starts_with('/') || last == rule.npos ||
      last > rule.rfind('/')) {
    return last;
  }
  for (size_t dollar = rule.find('$'); dollar != rule.npos;
       dollar = rule.find('$', dollar + 1)) {
    if (rule[dollar - 1] != '\\' &&
        StartsWithOption(rule.substr(dollar + 1))) {
      return dollar;
    }
  }
  return rule.npos;
}

bool IsRegex(std::string_view pattern) {
  return pattern.size() > 2 && pattern.front() == '/' && pattern.back() == '/';
}

// An ordinary pattern, split into its anchors and the body between them.
// || is the start of the host or of any label in it, | at the start is the
// start of the URL, | at the end is its end. In the body * is any run of
// characters, ^ one separator or the end, and every other byte itself.
struct Shape {
  enum Anchor : uint8_t { kNone, kStart, kHost } anchor = kNone;
  bool end = false;
  size_t begin = 0, size = 0;  // The body, within the pattern.
};

Shape ShapeOf(std::string_view pattern) {
  Shape shape;
  if (pattern.starts_with("||")) {
    shape = {Shape::kHost, false, 2};
  } else if (pattern.starts_with('|')) {
    shape = {Shape::kStart, false, 1};
  }
  shape.end = pattern.size() > shape.begin && pattern.back() == '|';
  shape.size = pattern.size() - shape.begin - (shape.end ? 1 : 0);
  return shape;
}

bool Separator(char c) {
  return !base::IsAsciiAlphaNumeric(c) && c != '_' && c != '.' && c != '%' &&
         c != '-';
}

// Whether `body` matches `url` from `at`, and through to its end if `end`.
// One backtrack point is enough: each step but * matches one character, or
// for ^ only at the end, none. `url` is lowercased unless `match_case`.
bool BodyMatchesAt(std::string_view body,
                   bool match_case,
                   bool end,
                   std::string_view url,
                   size_t at) {
  size_t i = 0, j = at, star = body.npos, resume = 0;
  while (true) {
    if (i == body.size()) {
      if (!end || j == url.size()) {
        return true;
      }
    } else if (body[i] == '*') {
      star = ++i;
      resume = j;
      continue;
    } else if (body[i] == '^' && (j == url.size() || Separator(url[j]))) {
      ++i;
      j += j < url.size();
      continue;
    } else if (body[i] != '^' && j < url.size() &&
               (match_case ? body[i] : base::ToLowerASCII(body[i])) == url[j]) {
      ++i;
      ++j;
      continue;
    }
    if (star == body.npos || resume >= url.size()) {
      return false;
    }
    i = star;
    j = ++resume;
  }
}

bool ShapeMatches(const Shape& shape,
                  std::string_view body,
                  bool match_case,
                  std::string_view url) {
  const auto at = [&](size_t start) {
    return BodyMatchesAt(body, match_case, shape.end, url, start);
  };
  if (shape.anchor == Shape::kStart) {
    return at(0);
  }
  if (shape.anchor == Shape::kHost) {
    // A scheme, ://, then the host start or the character after any dot
    // before the path, query or fragment.
    const size_t colon = url.find("://");
    if (colon == url.npos || colon == 0 || !base::IsAsciiAlpha(url[0]) ||
        url.substr(0, colon).find_first_not_of(
            "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+.-") !=
            url.npos) {
      return false;
    }
    const size_t host = colon + 3;
    const size_t authority_end =
        std::min(url.find_first_of("/?#", host), url.size());
    if (at(host)) {
      return true;
    }
    for (size_t dot = url.find('.', host); dot < authority_end;
         dot = url.find('.', dot + 1)) {
      if (at(dot + 1)) {
        return true;
      }
    }
    return false;
  }
  if (!body.empty() && body[0] == '*') {
    return at(0);
  }
  // Unanchored: try each place the first character of the body occurs.
  const bool literal = !body.empty() && body[0] != '^';
  const char first = literal && !match_case ? base::ToLowerASCII(body[0])
                     : literal              ? body[0]
                                            : 0;
  for (size_t start = 0; start <= url.size(); ++start) {
    if (literal) {
      start = url.find(first, start);
      if (start == url.npos) {
        return false;
      }
    }
    if (at(start)) {
      return true;
    }
  }
  return false;
}

// URL tokens: maximal runs of these characters, compared lowercased.
bool TokenChar(char c) {
  return base::IsAsciiAlphaNumeric(c) || c == '%';
}

// Too common to narrow anything: a rule keyed on one is still checked often.
bool CommonToken(std::string_view token) {
  for (const std::string_view common :
       {"http", "https", "www", "com", "net", "org", "js", "html", "php"}) {
    if (token == common) {
      return true;
    }
  }
  return false;
}

// The longest literal run of a pattern that must appear in every URL it
// matches as a whole token: bounded on each side by a literal separator, ^ or
// an anchor, never by a wildcard. Empty when there is none, or for a regex.
// (The token prefilter of uBlock Origin and Adblock Plus, reimplemented.)
std::string IndexToken(std::string_view pattern) {
  if (IsRegex(pattern)) {
    return {};
  }
  const bool host_anchor = pattern.starts_with("||");
  const bool start_anchor = !host_anchor && pattern.starts_with('|');
  const size_t begin = host_anchor ? 2 : start_anchor ? 1 : 0;
  const bool end_anchor = pattern.size() > begin && pattern.back() == '|';
  const size_t end = pattern.size() - (end_anchor ? 1 : 0);
  std::string_view best;
  bool best_common = true;
  for (size_t i = begin; i < end;) {
    if (!TokenChar(pattern[i])) {
      ++i;
      continue;
    }
    size_t j = i;
    while (j < end && TokenChar(pattern[j])) {
      ++j;
    }
    const bool left = i > begin ? pattern[i - 1] != '*' : begin > 0;
    const bool right = j < end ? pattern[j] != '*' : end_anchor;
    const auto token = pattern.substr(i, j - i);
    const bool common = CommonToken(base::ToLowerASCII(token));
    if (left && right && token.size() >= 2 &&
        (best.empty() || (best_common && !common) ||
         (common == best_common && token.size() > best.size()))) {
      best = token;
      best_common = common;
    }
    i = j;
  }
  return base::ToLowerASCII(best);
}

constexpr std::string_view kTypes[] = {
    "script",   "image",       "stylesheet", "xmlhttprequest",
    "document", "subdocument", "websocket",  "font",
    "media",    "object",      "ping",       "other"};

// The bit of a request type, none for a type no rule can name.
uint16_t TypeBit(std::string_view type) {
  const auto found = std::ranges::find(kTypes, type);
  return found == std::end(kTypes) ? 0 : 1u << (found - std::begin(kTypes));
}

std::string SourcesKey(const std::vector<Source>& sources) {
  crypto::hash::Hasher hash(crypto::hash::kSha256);
  for (const auto& source : sources) {
    for (const auto* part : {&source.id, &source.text}) {
      hash.Update(base::NumberToString(part->size()) + ":");
      hash.Update(*part);
    }
  }
  std::array<uint8_t, crypto::hash::kSha256Size> digest;
  hash.Finish(digest);
  return std::string(base::as_string_view(digest));
}

std::unique_ptr<RE2> CompileRegex(std::string_view pattern, bool match_case) {
  RE2::Options options;
  options.set_log_errors(false);
  options.set_case_sensitive(match_case);
  options.set_max_mem(64 * 1024);
  return std::make_unique<RE2>(pattern, options);
}

struct SharedEngines {
  base::Lock lock;
  std::map<std::string, std::weak_ptr<const Engine>> engines;
};

SharedEngines& Shared() {
  static base::NoDestructor<SharedEngines> shared;
  return *shared;
}

// Returns the 1-based entry index inside `index`, or 0 when absent.
uint32_t LookupStringIndex(const cache::StringIndex* index,
                           std::string_view key) {
  const auto* slots = index->hash_slots();
  if (!slots || slots->empty()) {
    return 0;
  }
  const auto* keys = index->keys();
  const uint32_t hash = HashKey(key);
  const size_t mask = slots->size() - 1;
  for (size_t pos = hash & mask;; pos = (pos + 1) & mask) {
    const auto* slot = slots->Get(pos);
    const uint32_t entry = slot->entry();
    if (entry == 0) {
      return 0;
    }
    if (slot->hash() == hash && keys->Get(entry - 1)->string_view() == key) {
      return entry;
    }
  }
}

bool VerifyStringIndex(const cache::StringIndex* index, size_t max_value) {
  const auto* keys = index->keys();
  const auto* slices = index->slices();
  const auto* values = index->values();
  const auto* slots = index->hash_slots();
  const size_t key_count = keys->size();
  if (slices->size() != key_count) {
    return false;
  }
  const size_t value_count = values->size();
  for (size_t i = 0; i < key_count; ++i) {
    const auto* slice = slices->Get(i);
    if (slice->begin() > value_count ||
        slice->count() > value_count - slice->begin()) {
      return false;
    }
  }
  for (uint32_t value : *values) {
    if (value >= max_value) {
      return false;
    }
  }
  if (key_count == 0) {
    return !slots || slots->empty();
  }
  if (!slots) {
    return false;
  }
  const size_t slot_count = slots->size();
  if (slot_count <= key_count || (slot_count & (slot_count - 1)) != 0) {
    return false;
  }
  size_t occupied = 0;
  for (const auto* slot : *slots) {
    const uint32_t entry = slot->entry();
    if (entry == 0) {
      continue;
    }
    if (entry > key_count) {
      return false;
    }
    ++occupied;
  }
  return occupied == key_count;
}

flatbuffers::Offset<cache::StringIndex> BuildStringIndex(
    flatbuffers::FlatBufferBuilder& builder,
    const absl::flat_hash_map<std::string, std::vector<uint32_t>>& map) {
  using EntryPtr = const std::pair<const std::string, std::vector<uint32_t>>*;
  std::vector<EntryPtr> entries;
  entries.reserve(map.size());
  size_t total_values = 0;
  for (const auto& entry : map) {
    entries.push_back(&entry);
    total_values += entry.second.size();
  }
  std::ranges::sort(entries, [](EntryPtr a, EntryPtr b) {
    return a->first < b->first;
  });

  std::vector<flatbuffers::Offset<flatbuffers::String>> fb_keys;
  fb_keys.reserve(entries.size());
  std::vector<cache::IndexSlice> slices;
  slices.reserve(entries.size());
  std::vector<uint32_t> values;
  values.reserve(total_values);
  for (EntryPtr entry : entries) {
    fb_keys.push_back(builder.CreateString(entry->first));
    slices.emplace_back(static_cast<uint32_t>(values.size()),
                        static_cast<uint32_t>(entry->second.size()));
    values.insert(values.end(), entry->second.begin(), entry->second.end());
  }

  std::vector<cache::HashSlot> slots;
  if (!entries.empty()) {
    const size_t min_slots = entries.size() + (entries.size() >> 1) + 1;
    size_t slot_count = 2;
    while (slot_count < min_slots) {
      slot_count <<= 1;
    }
    slots.assign(slot_count, cache::HashSlot(0, 0));
    const size_t mask = slot_count - 1;
    for (size_t i = 0; i < entries.size(); ++i) {
      const uint32_t hash = HashKey(entries[i]->first);
      size_t pos = hash & mask;
      while (slots[pos].entry() != 0) {
        pos = (pos + 1) & mask;
      }
      slots[pos] = cache::HashSlot(hash, static_cast<uint32_t>(i + 1));
    }
  }

  const auto keys_vec = builder.CreateVector(fb_keys);
  const auto slices_vec = builder.CreateVectorOfStructs(slices);
  const auto values_vec = builder.CreateVector(values);
  const auto slots_vec =
      slots.empty()
          ? flatbuffers::Offset<flatbuffers::Vector<const cache::HashSlot*>>()
          : builder.CreateVectorOfStructs(slots);
  return cache::CreateStringIndex(builder, keys_vec, slices_vec, values_vec,
                                  slots_vec);
}

bool HasUnconditionalGenericException(const cache::CompiledFilters* compiled,
                                      std::string_view cos_pool,
                                      const CosmeticKey& target) {
  const auto* exceptions = compiled->unconditional_generic_exceptions();
  if (exceptions->empty()) {
    return false;
  }
  const auto* cosmetics = compiled->cosmetics();
  size_t lo = 0;
  size_t hi = exceptions->size();
  while (lo < hi) {
    const size_t mid = lo + (hi - lo) / 2;
    const CosmeticKey mid_key =
        KeyOf(cos_pool, cosmetics->Get(exceptions->Get(mid)));
    if (mid_key < target) {
      lo = mid + 1;
    } else if (target < mid_key) {
      hi = mid;
    } else {
      return true;
    }
  }
  return false;
}

std::vector<uint32_t> MatchingCosmeticDomains(
    const cache::StringIndex* cosmetic_host_index,
    std::string_view host) {
  std::vector<uint32_t> matching_domains;
  const auto* slices = cosmetic_host_index->slices();
  const auto* values = cosmetic_host_index->values();
  for (auto suffix = host; !suffix.empty();) {
    if (const uint32_t entry = LookupStringIndex(cosmetic_host_index, suffix)) {
      const auto* slice = slices->Get(entry - 1);
      const uint32_t end = slice->begin() + slice->count();
      for (uint32_t i = slice->begin(); i < end; ++i) {
        matching_domains.push_back(values->Get(i));
      }
    }
    const size_t dot = suffix.find('.');
    if (dot == suffix.npos) {
      break;
    }
    suffix.remove_prefix(dot + 1);
  }
  std::ranges::sort(matching_domains);
  const auto duplicates = std::ranges::unique(matching_domains);
  matching_domains.erase(duplicates.begin(), duplicates.end());
  return matching_domains;
}

base::DictValue ProceduralDict(std::string_view cos_pool,
                               const cache::CosmeticRuleRow* rule) {
  return base::DictValue()
      .Set("selector", CosmeticSelector(cos_pool, rule))
      .Set("op", CosmeticOp(rule))
      .Set("value", CosmeticValue(cos_pool, rule));
}

std::unique_ptr<base::MemoryMappedFile> MapCacheReadOnly(
    const base::FilePath& cache_file) {
  if (cache_file.empty() || base::IsLink(cache_file.DirName()) ||
      base::IsLink(cache_file)) {
    return nullptr;
  }
  base::File file;
#if BUILDFLAG(IS_POSIX)
  const int fd = HANDLE_EINTR(
      open(cache_file.value().c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC));
  if (fd < 0) {
    return nullptr;
  }
  file = base::File(fd);
  struct stat st = {};
  if (fstat(file.GetPlatformFile(), &st) != 0 || !S_ISREG(st.st_mode) ||
      st.st_size <= static_cast<off_t>(crypto::hash::kSha256Size) ||
      static_cast<uint64_t>(st.st_size) > kMaxFilterCacheBytes) {
    return nullptr;
  }
#else
  file.Initialize(cache_file, base::File::FLAG_OPEN | base::File::FLAG_READ);
  base::File::Info info;
  if (!file.IsValid() || !file.GetInfo(&info) || info.is_directory ||
      info.is_symbolic_link ||
      info.size <= static_cast<int64_t>(crypto::hash::kSha256Size) ||
      static_cast<uint64_t>(info.size) > kMaxFilterCacheBytes) {
    return nullptr;
  }
#endif
  auto mapped = std::make_unique<base::MemoryMappedFile>();
  if (!mapped->Initialize(std::move(file),
                          base::MemoryMappedFile::READ_ONLY) ||
      mapped->length() <= crypto::hash::kSha256Size ||
      mapped->length() > kMaxFilterCacheBytes) {
    return nullptr;
  }
  return mapped;
}

struct ParsedRuleExtra {
  std::vector<std::string> domains;
  std::string regex_pattern;
  int32_t regex_index = -1;
  std::string redirect;
  std::string remove_param;
  std::string method;
};

}  // namespace

struct Engine::Backing {
  static constexpr size_t kTrackedRuleUses = 256;

  std::unique_ptr<base::MemoryMappedFile> mapped_file;
  flatbuffers::DetachedBuffer owned_buffer;
  size_t flatbuffer_size = 0;
  std::vector<std::unique_ptr<RE2>> regexes;
  // RegexDiagnostics() only reports the first 256 rules.
  mutable std::array<std::atomic<uint64_t>, kTrackedRuleUses> rule_uses{};

  base::span<const uint8_t> bytes() const {
    if (mapped_file) {
      return mapped_file->bytes().first(flatbuffer_size);
    }
    return base::span<const uint8_t>(owned_buffer).first(flatbuffer_size);
  }
  const cache::CompiledFilters* root() const {
    return cache::GetCompiledFilters(bytes().data());
  }
};

Engine::GenericCosmeticData::GenericCosmeticData() = default;
Engine::GenericCosmeticData::~GenericCosmeticData() = default;
Engine::GenericCosmeticData::GenericCosmeticData(GenericCosmeticData&&) =
    default;
Engine::GenericCosmeticData& Engine::GenericCosmeticData::operator=(
    GenericCosmeticData&&) = default;
Engine::SplitCosmetics::SplitCosmetics() = default;
Engine::SplitCosmetics::~SplitCosmetics() = default;
Engine::SplitCosmetics::SplitCosmetics(SplitCosmetics&&) = default;
Engine::SplitCosmetics& Engine::SplitCosmetics::operator=(SplitCosmetics&&) =
    default;
Engine::Engine() = default;
Engine::~Engine() = default;

bool Engine::is_memory_mapped() const {
  return backing_ && backing_->mapped_file != nullptr;
}

base::DictValue Decision::ToValue() const {
  base::DictValue result;
  result.Set("shouldBlock", block);
  result.Set("important", important);
  result.Set("hasFilter", has_filter);
  result.Set("hasException", has_exception);
  result.Set("filter", filter);
  result.Set("exception", exception);
  result.Set("redirect", redirect);
  result.Set("rewrittenUrl", rewritten_url);
  result.Set("sourceId", source_id);
  result.Set("sourceLine", source_line);
  return result;
}

std::shared_ptr<const Engine> Engine::Compile(
    const std::vector<Source>& sources) {
  return CompileWithKey(sources, SourcesKey(sources));
}

std::shared_ptr<const Engine> Engine::CompileWithKey(
    const std::vector<Source>& sources,
    std::string_view sources_key) {
  std::vector<std::string> source_ids;
  source_ids.reserve(sources.size());

  std::string network_text_pool;
  std::vector<cache::NetworkRuleRow> rules;
  std::vector<ParsedRuleExtra> rule_extras;
  absl::flat_hash_map<std::string, std::vector<uint32_t>> host_index;
  absl::flat_hash_map<std::string, std::vector<uint32_t>> token_index;
  std::vector<uint32_t> untokened_rules;
  std::vector<uint32_t> regex_rule_indices;
  std::vector<std::unique_ptr<RE2>> regexes;

  std::string cosmetic_text_pool;
  std::vector<std::string> cosmetic_domains;
  std::vector<cache::CosmeticRuleRow> cosmetics;
  absl::flat_hash_map<std::string, std::vector<uint32_t>> cosmetic_host_index;
  std::vector<uint32_t> generic_cosmetics;
  std::vector<uint32_t> conditional_generic_cosmetics;

  base::ListValue diagnostics;
  size_t compiled_memory = 0;

  for (const auto& source : sources) {
    const auto source_index = static_cast<uint32_t>(source_ids.size());
    source_ids.push_back(source.id);
    int network = 0, cosmetic = 0, line = 0, parse_errors = 0, over_limit = 0;
    base::ListValue errors;
    const auto invalid = [&](std::string_view text) {
      ++parse_errors;
      if (errors.size() < 128) {
        errors.Append("line " + base::NumberToString(line) + ": " +
                      std::string(text).substr(0, 256));
      }
    };
    for (std::string_view raw : base::SplitStringPiece(
             source.text, "\n", base::TRIM_WHITESPACE, base::SPLIT_WANT_ALL)) {
      ++line;
      if (raw.empty() || raw.front() == '!' || raw.front() == '[') {
        continue;
      }
      if (raw.size() > 8192) {
        invalid(raw);
        continue;
      }
      size_t sep = raw.find("#@#");
      const bool cosmetic_exception = sep != raw.npos;
      if (!cosmetic_exception) {
        sep = raw.find("##");
      }
      if (sep != raw.npos) {
        if (cosmetics.size() >= kMaxCosmeticRules) {
          ++over_limit;
          continue;
        }
        auto domains =
            base::SplitString(raw.substr(0, sep), ",", base::TRIM_WHITESPACE,
                              base::SPLIT_WANT_NONEMPTY);
        std::string_view selector =
            raw.substr(sep + (cosmetic_exception ? 3 : 2));
        uint8_t op_kind = 0;
        std::string_view op_value;
        bool valid = true;
        for (uint8_t kind = 1; kind < kCosmeticOps.size(); ++kind) {
          const std::string_view op = kCosmeticOps[kind];
          const auto pos = selector.find(op);
          if (pos == selector.npos) {
            continue;
          }
          if (selector.back() != ')') {
            valid = false;
            break;
          }
          op_kind = kind;
          op_value = selector.substr(pos + op.size(),
                                     selector.size() - pos - op.size() - 1);
          selector = selector.substr(0, pos);
          break;
        }
        if (!valid || !SafeSelector(selector) ||
            selector.find(":has-text(") != selector.npos ||
            selector.find(":matches-") != selector.npos ||
            selector.find("+js(") != selector.npos ||
            cosmetic_text_pool.size() + selector.size() + op_value.size() >
                std::numeric_limits<uint32_t>::max()) {
          invalid(raw);
          continue;
        }
        const auto index = static_cast<uint32_t>(cosmetics.size());
        const auto domains_begin =
            static_cast<uint32_t>(cosmetic_domains.size());
        const auto domains_count = static_cast<uint16_t>(domains.size());
        bool generic = true;
        for (std::string& domain : domains) {
          if (!domain.starts_with('~')) {
            auto& bucket = cosmetic_host_index[domain];
            if (bucket.empty() || bucket.back() != index) {
              bucket.push_back(index);
            }
            generic = false;
          }
          cosmetic_domains.push_back(std::move(domain));
        }
        if (generic) {
          generic_cosmetics.push_back(index);
          // Only ~domain generic rules depend on the document's host.
          // Unconditional generic #@# exceptions apply on every host and are
          // pre-subtracted once below.
          if (domains_count > 0) {
            conditional_generic_cosmetics.push_back(index);
          }
        }
        const auto selector_offset =
            static_cast<uint32_t>(cosmetic_text_pool.size());
        cosmetic_text_pool.append(selector);
        const auto value_offset =
            static_cast<uint32_t>(cosmetic_text_pool.size());
        cosmetic_text_pool.append(op_value);
        cosmetics.emplace_back(selector_offset, value_offset, domains_begin,
                               static_cast<uint16_t>(selector.size()),
                               static_cast<uint16_t>(op_value.size()),
                               domains_count, cosmetic_exception, op_kind);
        ++cosmetic;
        continue;
      }

      const std::string_view full_text = raw;
      uint16_t flags = 0;
      uint16_t types = 0;
      uint16_t excluded = 0;
      ParsedRuleExtra extra;
      const bool is_exception = raw.starts_with("@@");
      if (is_exception) {
        flags |= kRuleException;
        raw.remove_prefix(2);
      }
      const auto dollar = OptionsStart(raw);
      const auto pattern = raw.substr(0, dollar);
      bool match_case = false;
      bool valid = true;
      if (dollar != raw.npos) {
        for (auto option : base::SplitStringPiece(raw.substr(dollar + 1), ",",
                                                  base::TRIM_WHITESPACE,
                                                  base::SPLIT_WANT_NONEMPTY)) {
          const bool negate = option.starts_with('~');
          if (negate) {
            option.remove_prefix(1);
          }
          if (const auto bit = TypeBit(option)) {
            (negate ? excluded : types) |= bit;
          } else if (option == "third-party") {
            flags |= kRuleHasThirdParty;
            if (!negate) {
              flags |= kRuleThirdParty;
            } else {
              flags &= ~kRuleThirdParty;
            }
          } else if (option == "important" && !negate) {
            flags |= kRuleImportant;
          } else if (option == "match-case" && !negate) {
            match_case = true;
            flags |= kRuleMatchCase;
          } else if (option.starts_with("domain=") && !negate) {
            extra.domains =
                base::SplitString(option.substr(7), "|", base::TRIM_WHITESPACE,
                                  base::SPLIT_WANT_NONEMPTY);
          } else if (option.starts_with("method=") && !negate) {
            extra.method = base::ToUpperASCII(option.substr(7));
          } else if (option.starts_with("redirect=") && !negate) {
            auto value = option.substr(9);
            if (value != "nooptext" && value != "1x1.gif" &&
                value != "noopjs") {
              valid = false;
            } else {
              extra.redirect = std::string(value);
            }
          } else if (option.starts_with("removeparam=") && !negate) {
            extra.remove_param = std::string(option.substr(12));
            if (extra.remove_param.empty() ||
                extra.remove_param.find_first_not_of(
                    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz012345"
                    "6789_-.%") != std::string::npos) {
              valid = false;
            }
          } else {
            valid = false;
          }
        }
      }
      // A pattern RE2 would refuse as text: never one that can match a URL.
      if (!valid || pattern.empty() || pattern.size() > 4096 ||
          !base::IsStringUTF8AllowingNoncharacters(pattern) ||
          network_text_pool.size() + full_text.size() >
              std::numeric_limits<uint32_t>::max()) {
        invalid(full_text);
        continue;
      }
      if (rules.size() >= kMaxNetworkRules) {
        ++over_limit;
        continue;
      }
      std::string host_key;
      bool pure_host = false;
      if (pattern.starts_with("||")) {
        auto host = pattern.substr(2);
        host = host.substr(
            0, host.find_first_not_of(
                   "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
                   "0123456789.-"));
        // Only a whole host is a key: one followed by more of it, or by a
        // wildcard, would never be met when the request's host is walked.
        const auto after = pattern.substr(2 + host.size());
        const bool whole =
            (after.size() == 1 && after[0] == '|') ||
            (!after.empty() &&
             std::string_view("^/:").find(after[0]) != std::string_view::npos);
        if (whole && !host.empty() && !host.starts_with('.') &&
            !host.ends_with('.')) {
          host_key = base::ToLowerASCII(host);
          pure_host = pattern.size() == host.size() + 3 && pattern.back() == '^';
        }
      }
      if (pure_host) {
        flags |= kRulePureHost;
      }
      // A whole-site rule is matched by its host bucket alone: a request
      // reaches it only when its host is that host or under it, which is all
      // ||host^ says. A match-case rule with capitals is checked as written,
      // since a canonical host is lowercase and it may be meant never to match.
      if (pure_host &&
          (!match_case || host_key == pattern.substr(2, host_key.size()))) {
        flags |= kRuleByHost;
      }
      uint16_t pattern_begin = 0;
      uint16_t pattern_size = 0;
      if (IsRegex(pattern)) {
        const std::string_view regex_body =
            pattern.substr(1, pattern.size() - 2);
        auto compiled = CompileRegex(regex_body, match_case);
        if (!compiled->ok()) {
          invalid(full_text);
          continue;
        }
        const auto memory = static_cast<size_t>(compiled->ProgramSize()) * 64;
        if (compiled_memory + memory > kMaxCompiledBytes) {
          ++over_limit;
          continue;
        }
        compiled_memory += memory;
        extra.regex_pattern = std::string(regex_body);
        extra.regex_index = static_cast<int32_t>(regexes.size());
        regexes.push_back(std::move(compiled));
      } else {
        // Everything else is matched from its own text, with no program
        // (Adblock Plus and uBlock Origin match the same way). A program per
        // rule was most of the engine's memory.
        Shape shape = ShapeOf(pattern);
        shape.begin += is_exception ? 2 : 0;
        flags |= static_cast<uint16_t>(shape.anchor) << kRuleAnchorShift;
        if (shape.end) {
          flags |= kRuleAnchorEnd;
        }
        pattern_begin = static_cast<uint16_t>(shape.begin);
        pattern_size = static_cast<uint16_t>(shape.size);
      }

      const auto rule_index = static_cast<uint32_t>(rules.size());
      if (extra.regex_index >= 0) {
        regex_rule_indices.push_back(rule_index);
      }
      int32_t extras_index = -1;
      if (!extra.domains.empty()) {
        flags |= kRuleHasDomains;
      }
      if (!extra.method.empty()) {
        flags |= kRuleHasMethod;
      }
      if (extra.regex_index >= 0) {
        flags |= kRuleHasRegex;
      }
      if (!extra.domains.empty() || extra.regex_index >= 0 ||
          !extra.redirect.empty() || !extra.remove_param.empty() ||
          !extra.method.empty()) {
        extras_index = static_cast<int32_t>(rule_extras.size());
        rule_extras.push_back(std::move(extra));
      }
      if (!host_key.empty()) {
        flags |= kRuleInHostBucket;
        host_index[host_key].push_back(rule_index);
      } else if (auto token = IndexToken(pattern); !token.empty()) {
        token_index[token].push_back(rule_index);
      } else {
        untokened_rules.push_back(rule_index);
      }
      const auto text_offset = static_cast<uint32_t>(network_text_pool.size());
      network_text_pool.append(full_text);
      rules.emplace_back(text_offset, source_index, line, extras_index,
                         static_cast<uint16_t>(full_text.size()), pattern_begin,
                         pattern_size, flags, types, excluded);
      ++network;
    }
    base::DictValue diagnostic;
    diagnostic.Set("id", source.id);
    diagnostic.Set("networkRuleCount", network);
    diagnostic.Set("cosmeticRuleCount", cosmetic);
    diagnostic.Set("parseErrorCount", parse_errors);
    diagnostic.Set("overLimitCount", over_limit);
    diagnostic.Set("invalidLines", std::move(errors));
    diagnostics.Append(std::move(diagnostic));
  }

  // Precompute unconditional generic cosmetic exceptions, CSS sheets,
  // procedural rules, and token index directly into the FlatBuffer.
  const std::string_view cos_pool_view = cosmetic_text_pool;
  const auto key_of_index = [&](uint32_t index) -> CosmeticKey {
    return KeyOf(cos_pool_view, &cosmetics[index]);
  };
  std::vector<uint32_t> unconditional_generic_exceptions;
  for (const uint32_t index : generic_cosmetics) {
    const auto& rule = cosmetics[index];
    if (rule.domains_count() == 0 && rule.exception()) {
      unconditional_generic_exceptions.push_back(index);
    }
  }
  std::ranges::sort(unconditional_generic_exceptions,
                    [&](uint32_t a, uint32_t b) {
                      return key_of_index(a) < key_of_index(b);
                    });
  const auto dup_exc = std::ranges::unique(
      unconditional_generic_exceptions, [&](uint32_t a, uint32_t b) {
        return key_of_index(a) == key_of_index(b);
      });
  unconditional_generic_exceptions.erase(dup_exc.begin(), dup_exc.end());

  const auto is_unconditional_exception = [&](const CosmeticKey& target) {
    size_t lo = 0;
    size_t hi = unconditional_generic_exceptions.size();
    while (lo < hi) {
      const size_t mid = lo + (hi - lo) / 2;
      const CosmeticKey mid_key =
          key_of_index(unconditional_generic_exceptions[mid]);
      if (mid_key < target) {
        lo = mid + 1;
      } else if (target < mid_key) {
        hi = mid;
      } else {
        return true;
      }
    }
    return false;
  };

  const size_t expected_generic =
      std::min(generic_cosmetics.size(), kMaxGenericCosmeticSelectors);
  std::vector<uint32_t> unconditional_generic_offsets;
  unconditional_generic_offsets.reserve(expected_generic + 1);
  unconditional_generic_offsets.push_back(0);
  std::string unconditional_generic_css;
  unconditional_generic_css.reserve(expected_generic * 44);
  std::vector<uint32_t> unconditional_generic_procedural;
  std::string generic_unindexed_css;
  std::vector<cache::IndexedGenericCosmetic> generic_indexed;
  generic_indexed.reserve(expected_generic);
  std::vector<cache::UnindexedGenericCosmetic> generic_unindexed;
  uint32_t generic_total_count = 0;

  for (const uint32_t index : generic_cosmetics) {
    const auto& rule = cosmetics[index];
    if (rule.domains_count() > 0 || rule.exception() ||
        is_unconditional_exception(key_of_index(index))) {
      continue;
    }
    if (rule.op_kind() == 0) {
      const std::string_view sel = CosmeticSelector(cos_pool_view, &rule);
      if (generic_total_count < kMaxGenericCosmeticSelectors &&
          SafeSheetSelector(sel)) {
        const uint32_t rank = generic_total_count++;
        unconditional_generic_css.append(sel);
        unconditional_generic_css.append("{display:none!important}\n");
        unconditional_generic_offsets.push_back(
            static_cast<uint32_t>(unconditional_generic_css.size()));
        bool is_id = false;
        uint16_t tok_begin = 0;
        uint16_t tok_size = 0;
        if (ExtractGenericCosmeticTokenSpan(sel, &is_id, &tok_begin,
                                            &tok_size)) {
          generic_indexed.emplace_back(rank, index, tok_begin, tok_size, is_id);
        } else {
          generic_unindexed.emplace_back(rank, index);
          generic_unindexed_css.append(sel);
          generic_unindexed_css.append("{display:none!important}\n");
        }
      }
    } else if (unconditional_generic_procedural.size() <
               kMaxCosmeticProcedural) {
      unconditional_generic_procedural.push_back(index);
    }
  }

  flatbuffers::FlatBufferBuilder builder(1024);
  const auto optional_string = [&](std::string_view value) {
    return value.empty() ? flatbuffers::Offset<flatbuffers::String>()
                         : builder.CreateString(value);
  };
  const auto optional_domains = [&](const std::vector<std::string>& domains) {
    return domains.empty()
               ? flatbuffers::Offset<flatbuffers::Vector<
                     flatbuffers::Offset<flatbuffers::String>>>()
               : builder.CreateVectorOfStrings(domains);
  };

  std::vector<flatbuffers::Offset<cache::NetworkRuleExtra>> fb_extras;
  fb_extras.reserve(rule_extras.size());
  for (const auto& extra : rule_extras) {
    const auto domains = optional_domains(extra.domains);
    const auto regex_pattern = optional_string(extra.regex_pattern);
    const auto redirect = optional_string(extra.redirect);
    const auto remove_param = optional_string(extra.remove_param);
    const auto method = optional_string(extra.method);
    fb_extras.push_back(cache::CreateNetworkRuleExtra(
        builder, domains, regex_pattern, extra.regex_index, redirect,
        remove_param, method));
  }

  const auto fb_host_index = BuildStringIndex(builder, host_index);
  const auto fb_token_index = BuildStringIndex(builder, token_index);
  const auto fb_cosmetic_host_index =
      BuildStringIndex(builder, cosmetic_host_index);
  const auto diagnostics_json = base::WriteJson(diagnostics).value_or("");

  const auto net_pool_span = base::as_byte_span(network_text_pool);
  const auto cos_pool_span = base::as_byte_span(cosmetic_text_pool);
  cache::FinishCompiledFiltersBuffer(
      builder,
      cache::CreateCompiledFilters(
          builder, kFilterCacheVersion, builder.CreateString(sources_key),
          builder.CreateString(diagnostics_json),
          builder.CreateVectorOfStrings(source_ids),
          builder.CreateVector(net_pool_span.data(), net_pool_span.size()),
          builder.CreateVectorOfStructs(rules),
          builder.CreateVector(fb_extras), fb_host_index, fb_token_index,
          builder.CreateVector(untokened_rules),
          builder.CreateVector(regex_rule_indices),
          builder.CreateVector(cos_pool_span.data(), cos_pool_span.size()),
          builder.CreateVectorOfStrings(cosmetic_domains),
          builder.CreateVectorOfStructs(cosmetics), fb_cosmetic_host_index,
          builder.CreateVector(generic_cosmetics),
          builder.CreateVector(conditional_generic_cosmetics),
          builder.CreateVector(unconditional_generic_exceptions),
          builder.CreateString(unconditional_generic_css),
          builder.CreateVector(unconditional_generic_offsets),
          builder.CreateVector(unconditional_generic_procedural),
          generic_total_count, builder.CreateString(generic_unindexed_css),
          builder.CreateVectorOfStructs(generic_indexed),
          builder.CreateVectorOfStructs(generic_unindexed)));

  auto engine = std::shared_ptr<Engine>(new Engine);
  engine->backing_ = std::make_unique<Backing>();
  engine->backing_->owned_buffer = builder.Release();
  engine->backing_->flatbuffer_size = engine->backing_->owned_buffer.size();
  engine->backing_->regexes = std::move(regexes);
  engine->diagnostics_ = std::move(diagnostics);
  engine->rule_count_ = rules.size();
  engine->cosmetic_count_ = cosmetics.size();
  engine->generic_cosmetic_count_ = generic_total_count;
  engine->compiled_bytes_ = compiled_memory;
  engine->regex_count_ = engine->backing_->regexes.size();
  return engine;
}

std::shared_ptr<const Engine> Engine::CompileShared(
    const std::vector<Source>& sources,
    bool rebuild) {
  return LoadOrCompile(sources, base::FilePath(), rebuild).engine;
}

Engine::Build Engine::LoadOrCompile(const std::vector<Source>& sources,
                                    const base::FilePath& cache_file,
                                    bool rebuild) {
  auto& shared = Shared();
  std::string key = SourcesKey(sources);
  base::AutoLock hold(shared.lock);
  std::erase_if(shared.engines,
                [](const auto& item) { return item.second.expired(); });
  if (!rebuild) {
    if (auto engine = shared.engines[key].lock()) {
      return {.engine = std::move(engine), .sources_key = std::move(key)};
    }
    if (auto mapped = MapCacheReadOnly(cache_file)) {
      const size_t flatbuffer_size =
          mapped->length() - crypto::hash::kSha256Size;
      if (auto engine = RestoreCache(std::move(mapped), key, sources)) {
        shared.engines[key] = engine;
        return {.engine = std::move(engine),
                .sources_key = std::move(key),
                .flatbuffer_size = flatbuffer_size,
                .cache_hit = true};
      }
    }
  }
  auto engine = CompileWithKey(sources, key);
  shared.engines[key] = engine;
  return {.engine = std::move(engine), .sources_key = std::move(key)};
}

size_t Engine::SaveCache(std::string_view sources_key,
                         const base::FilePath& cache_file) const {
  const auto directory = cache_file.DirName();
  if (!backing_ || base::IsLink(directory) || base::IsLink(cache_file) ||
      !base::CreateDirectory(directory) ||
      !base::SetPosixFilePermissions(directory, 0700)) {
    return 0;
  }
  const auto* compiled = backing_->root();
  if (compiled->sources_key()->string_view() != sources_key ||
      compiled->diagnostics()->empty()) {
    return 0;
  }
  const base::span<const uint8_t> buffer = backing_->bytes();
  if (buffer.size() > kMaxFilterCacheBytes - crypto::hash::kSha256Size) {
    return 0;
  }
  const auto checksum = crypto::hash::Sha256(buffer);
  std::string data;
  data.reserve(buffer.size() + checksum.size());
  data.append(base::as_string_view(buffer));
  data.append(base::as_string_view(checksum));
  if (!base::ImportantFileWriter::WriteFileAtomically(cache_file, data)) {
    return 0;
  }
  base::SetPosixFilePermissions(cache_file, 0600);
  return buffer.size();
}

std::shared_ptr<const Engine> Engine::RestoreCache(
    std::unique_ptr<base::MemoryMappedFile> mapped,
    std::string_view expected_key,
    const std::vector<Source>& sources) {
  if (!mapped || !mapped->IsValid() ||
      mapped->length() <= crypto::hash::kSha256Size ||
      mapped->length() > kMaxFilterCacheBytes) {
    return nullptr;
  }
  const base::span<const uint8_t> bytes = mapped->bytes();
  const base::span<const uint8_t> buffer =
      bytes.first(bytes.size() - crypto::hash::kSha256Size);
  if (!std::ranges::equal(crypto::hash::Sha256(buffer),
                          bytes.last(crypto::hash::kSha256Size))) {
    return nullptr;
  }
  flatbuffers::Verifier::Options verify_opts;
  verify_opts.max_tables = kMaxNetworkRules + 64;
  flatbuffers::Verifier verifier(buffer.data(), buffer.size(), verify_opts);
  if (!cache::VerifyCompiledFiltersBuffer(verifier)) {
    return nullptr;
  }
  const auto* compiled = cache::GetCompiledFilters(buffer.data());
  if (compiled->version() != kFilterCacheVersion ||
      compiled->sources_key()->string_view() != expected_key ||
      compiled->source_ids()->size() != sources.size() ||
      compiled->network_rules()->size() > kMaxNetworkRules ||
      compiled->cosmetics()->size() > kMaxCosmeticRules) {
    return nullptr;
  }
  for (size_t i = 0; i < sources.size(); ++i) {
    if (compiled->source_ids()->Get(i)->string_view() != sources[i].id) {
      return nullptr;
    }
  }
  auto diagnostics = base::JSONReader::ReadList(
      compiled->diagnostics()->string_view(), base::JSON_PARSE_RFC);
  if (!diagnostics || diagnostics->size() != sources.size() ||
      !std::ranges::all_of(*diagnostics,
                           [](const auto& row) { return row.is_dict(); })) {
    return nullptr;
  }

  const std::string_view net_pool = BytePoolView(compiled->network_text_pool());
  const auto* network_rules = compiled->network_rules();
  const auto* extras = compiled->network_rule_extras();
  const size_t network_count = network_rules->size();
  const size_t extras_count = extras->size();

  const std::string_view cos_pool =
      BytePoolView(compiled->cosmetic_text_pool());
  const auto* cos_domains = compiled->cosmetic_domains();
  const auto* cosmetics = compiled->cosmetics();
  const size_t cosmetic_count = cosmetics->size();
  const size_t cos_domains_count = cos_domains->size();

  // Compile only the small set of /regex/ rules and cross-check every index.
  const auto* regex_indices = compiled->regex_rule_indices();
  const size_t regex_count = regex_indices->size();
  if (regex_count > network_count) {
    return nullptr;
  }
  std::vector<std::unique_ptr<RE2>> regexes;
  regexes.reserve(regex_count);
  size_t compiled_bytes = 0;
  for (size_t k = 0; k < regex_count; ++k) {
    const uint32_t rule_index = regex_indices->Get(k);
    if (rule_index >= network_count) {
      return nullptr;
    }
    const auto* row = network_rules->Get(rule_index);
    const int32_t eidx = row->extras_index();
    if (eidx < 0 || static_cast<size_t>(eidx) >= extras_count) {
      return nullptr;
    }
    const auto* extra = extras->Get(static_cast<size_t>(eidx));
    if (extra->regex_index() != static_cast<int32_t>(k) ||
        !extra->regex_pattern()) {
      return nullptr;
    }
    auto compiled_re = CompileRegex(extra->regex_pattern()->string_view(),
                                    (row->flags() & kRuleMatchCase) != 0);
    if (!compiled_re->ok()) {
      return nullptr;
    }
    compiled_bytes += static_cast<size_t>(compiled_re->ProgramSize()) * 64;
    if (compiled_bytes > kMaxCompiledBytes) {
      return nullptr;
    }
    regexes.push_back(std::move(compiled_re));
  }

  for (size_t i = 0; i < network_count; ++i) {
    const auto* row = network_rules->Get(i);
    const uint16_t flags = row->flags();
    const uint8_t anchor = (flags & kRuleAnchorMask) >> kRuleAnchorShift;
    if (row->source() >= sources.size() || row->text_size() > 8192 ||
        row->text_offset() > net_pool.size() ||
        row->text_size() > net_pool.size() - row->text_offset() ||
        row->line() < 1 || (flags & ~kAllValidRuleFlags) != 0 ||
        anchor > Shape::kHost ||
        static_cast<size_t>(row->pattern_begin()) + row->pattern_size() >
            row->text_size()) {
      return nullptr;
    }
    const int32_t eidx = row->extras_index();
    if (eidx < -1 ||
        (eidx >= 0 && static_cast<size_t>(eidx) >= extras_count)) {
      return nullptr;
    }
    const bool has_regex_flag = (flags & kRuleHasRegex) != 0;
    if (eidx < 0) {
      if (flags & (kRuleHasMethod | kRuleHasDomains | kRuleHasRegex)) {
        return nullptr;
      }
    } else {
      const auto* extra = extras->Get(static_cast<size_t>(eidx));
      if ((flags & kRuleHasMethod) && StrView(extra->method()).empty()) {
        return nullptr;
      }
      const int32_t ridx = extra->regex_index();
      if (ridx >= 0) {
        if (!has_regex_flag || static_cast<size_t>(ridx) >= regex_count ||
            regex_indices->Get(static_cast<size_t>(ridx)) != i ||
            !extra->regex_pattern()) {
          return nullptr;
        }
      } else if (has_regex_flag || ridx != -1 ||
                 extra->regex_pattern() != nullptr) {
        return nullptr;
      }
    }
  }

  if (!VerifyStringIndex(compiled->host_index(), network_count) ||
      !VerifyStringIndex(compiled->token_index(), network_count) ||
      !VerifyStringIndex(compiled->cosmetic_host_index(), cosmetic_count)) {
    return nullptr;
  }
  for (uint32_t rule_index : *compiled->untokened_rules()) {
    if (rule_index >= network_count) {
      return nullptr;
    }
  }

  for (const auto* row : *cosmetics) {
    if (row->op_kind() >= kCosmeticOps.size() ||
        row->selector_offset() > cos_pool.size() ||
        row->selector_size() > cos_pool.size() - row->selector_offset() ||
        row->value_offset() > cos_pool.size() ||
        row->value_size() > cos_pool.size() - row->value_offset() ||
        (row->op_kind() == 0 && row->value_size() != 0) ||
        row->domains_begin() > cos_domains_count ||
        row->domains_count() > cos_domains_count - row->domains_begin() ||
        !SafeSelector(CosmeticSelector(cos_pool, row))) {
      return nullptr;
    }
  }

  const auto verify_strictly_increasing =
      [&](const flatbuffers::Vector<uint32_t>* vec) {
        for (size_t i = 0; i < vec->size(); ++i) {
          const uint32_t idx = vec->Get(i);
          if (idx >= cosmetic_count || (i > 0 && idx <= vec->Get(i - 1))) {
            return false;
          }
        }
        return true;
      };
  if (!verify_strictly_increasing(compiled->generic_cosmetics()) ||
      !verify_strictly_increasing(compiled->conditional_generic_cosmetics())) {
    return nullptr;
  }

  const auto* uncond_exc = compiled->unconditional_generic_exceptions();
  for (size_t i = 0; i < uncond_exc->size(); ++i) {
    const uint32_t idx = uncond_exc->Get(i);
    if (idx >= cosmetic_count) {
      return nullptr;
    }
    if (i > 0 &&
        !(KeyOf(cos_pool, cosmetics->Get(uncond_exc->Get(i - 1))) <
          KeyOf(cos_pool, cosmetics->Get(idx)))) {
      return nullptr;
    }
  }

  const auto* uncond_proc = compiled->unconditional_generic_procedural();
  if (uncond_proc->size() > kMaxCosmeticProcedural) {
    return nullptr;
  }
  for (uint32_t idx : *uncond_proc) {
    if (idx >= cosmetic_count || cosmetics->Get(idx)->op_kind() == 0) {
      return nullptr;
    }
  }

  const uint32_t generic_total = compiled->generic_total_count();
  const auto* offsets = compiled->unconditional_generic_offsets();
  if (generic_total > kMaxGenericCosmeticSelectors ||
      offsets->size() != static_cast<size_t>(generic_total) + 1 ||
      offsets->Get(0) != 0) {
    return nullptr;
  }
  for (size_t i = 1; i < offsets->size(); ++i) {
    if (offsets->Get(i) < offsets->Get(i - 1)) {
      return nullptr;
    }
  }
  if (offsets->Get(generic_total) !=
      compiled->unconditional_generic_css()->size()) {
    return nullptr;
  }

  const auto* generic_indexed = compiled->generic_indexed();
  const auto* generic_unindexed = compiled->generic_unindexed();
  if (generic_indexed->size() + generic_unindexed->size() != generic_total) {
    return nullptr;
  }
  for (const auto* item : *generic_indexed) {
    if (item->rank() >= generic_total ||
        item->cosmetic_index() >= cosmetic_count || item->token_size() == 0) {
      return nullptr;
    }
    const size_t sel_size =
        cosmetics->Get(item->cosmetic_index())->selector_size();
    if (static_cast<size_t>(item->token_begin()) + item->token_size() >
        sel_size) {
      return nullptr;
    }
  }
  for (const auto* item : *generic_unindexed) {
    if (item->rank() >= generic_total ||
        item->cosmetic_index() >= cosmetic_count) {
      return nullptr;
    }
  }

  auto engine = std::shared_ptr<Engine>(new Engine);
  engine->backing_ = std::make_unique<Backing>();
  engine->backing_->mapped_file = std::move(mapped);
  engine->backing_->flatbuffer_size = buffer.size();
  engine->backing_->regexes = std::move(regexes);
  engine->diagnostics_ = std::move(*diagnostics);
  engine->rule_count_ = network_count;
  engine->cosmetic_count_ = cosmetic_count;
  engine->generic_cosmetic_count_ = generic_total;
  engine->compiled_bytes_ = compiled_bytes;
  engine->regex_count_ = engine->backing_->regexes.size();
  return engine;
}

Decision Engine::Evaluate(const Request& request) const {
  Decision decision;
  const auto* compiled = backing_->root();
  const std::string_view net_pool = BytePoolView(compiled->network_text_pool());
  const auto* network_rules = compiled->network_rules();
  const auto* extras = compiled->network_rule_extras();
  const cache::NetworkRuleRow* filter = nullptr;
  const cache::NetworkRuleRow* exception = nullptr;
  uint32_t filter_idx = 0;
  uint32_t exception_idx = 0;

  const std::string& spec = request.url.spec();
  // A page the person navigates to is blocked only by a rule that means a
  // whole document: one that names the type, or one that is a whole site
  // (||host^). A rule with no type is about what pages load, and a generic
  // path rule would otherwise block ordinary pages whose address happens to
  // match it (D-14; Adblock Plus and uBlock Origin draw the same line).
  // Exceptions stay as wide as they were: they only ever unblock.
  const bool top_level = request.type == "document";
  const uint16_t type = TypeBit(request.type);
  const std::string_view initiator_host = request.initiator.host();
  // Most URLs are already ASCII lowercase; avoid a heap copy on the common
  // path.
  std::string lower_buf;
  std::string_view lower = spec;
  for (char c : spec) {
    if (c >= 'A' && c <= 'Z') {
      lower_buf = base::ToLowerASCII(spec);
      lower = lower_buf;
      break;
    }
  }

  // Checked in place, bucket by bucket, never copied per request (NC-10). The
  // choice between matches keeps the full scan's: the first plain match, or
  // the last important one, in rank order.
  const auto rank_of = [](const cache::NetworkRuleRow* rule, uint32_t index) {
    return std::pair<bool, uint32_t>{(rule->flags() & kRuleInHostBucket) != 0,
                                     index};
  };
  const auto consider = [&](uint32_t rule_index) {
    const cache::NetworkRuleRow* rule = network_rules->Get(rule_index);
    const uint16_t flags = rule->flags();
    const bool is_exception = (flags & kRuleException) != 0;
    const bool pure_host = (flags & kRulePureHost) != 0;
    const uint16_t types = rule->types();
    if ((top_level && !is_exception && !pure_host && !(types & type)) ||
        ((flags & kRuleHasThirdParty) &&
         ((flags & kRuleThirdParty) != 0) != request.third_party) ||
        (types && !(types & type)) || (rule->excluded() & type)) {
      return;
    }
    const cache::NetworkRuleExtra* extra = nullptr;
    if (flags & (kRuleHasMethod | kRuleHasDomains)) {
      extra = extras->Get(static_cast<size_t>(rule->extras_index()));
      if ((flags & kRuleHasMethod) &&
          StrView(extra->method()) != request.method) {
        return;
      }
      if ((flags & kRuleHasDomains) &&
          !AppliesVector(extra->domains(), initiator_host)) {
        return;
      }
    }
    if (!(flags & kRuleByHost)) {
      if (flags & kRuleHasRegex) {
        if (!extra) {
          extra = extras->Get(static_cast<size_t>(rule->extras_index()));
        }
        if (!RE2::PartialMatch(
                spec, *backing_->regexes[static_cast<size_t>(
                          extra->regex_index())])) {
          return;
        }
      } else {
        const bool match_case = (flags & kRuleMatchCase) != 0;
        const Shape shape{
            static_cast<Shape::Anchor>((flags & kRuleAnchorMask) >>
                                       kRuleAnchorShift),
            (flags & kRuleAnchorEnd) != 0,
            rule->pattern_begin(),
            rule->pattern_size(),
        };
        const std::string_view body =
            net_pool.substr(rule->text_offset() + shape.begin, shape.size);
        if (!ShapeMatches(shape, body, match_case, match_case ? spec : lower)) {
          return;
        }
      }
    }
    if (rule_index < Backing::kTrackedRuleUses) {
      backing_->rule_uses[rule_index].fetch_add(1, std::memory_order_relaxed);
    }
    const cache::NetworkRuleRow*& chosen = is_exception ? exception : filter;
    uint32_t& chosen_idx = is_exception ? exception_idx : filter_idx;
    const bool important = (flags & kRuleImportant) != 0;
    const bool chosen_important =
        chosen ? (chosen->flags() & kRuleImportant) != 0 : false;
    if (!chosen ||
        (important != chosen_important
             ? important
             : important ? rank_of(rule, rule_index) >
                               rank_of(chosen, chosen_idx)
                         : rank_of(rule, rule_index) <
                               rank_of(chosen, chosen_idx))) {
      chosen = rule;
      chosen_idx = rule_index;
    }
  };

  for (uint32_t rule_index : *compiled->untokened_rules()) {
    consider(rule_index);
  }
  // A rule keyed on a token can match only a URL holding that whole token.
  // Look up the bucket first and deduplicate matched bucket IDs on stack so
  // misses allocate nothing and avoid O(T^2) string comparisons.
  const auto* token_index = compiled->token_index();
  const auto* token_slices = token_index->slices();
  const auto* token_values = token_index->values();
  absl::InlinedVector<uint32_t, 16> seen_buckets;
  for (size_t i = 0; i < lower.size();) {
    if (!TokenChar(lower[i])) {
      ++i;
      continue;
    }
    size_t j = i;
    while (j < lower.size() && TokenChar(lower[j])) {
      ++j;
    }
    const auto token = lower.substr(i, j - i);
    i = j;
    if (token.size() < 2) {
      continue;
    }
    const uint32_t entry = LookupStringIndex(token_index, token);
    if (entry == 0 ||
        std::ranges::find(seen_buckets, entry) != seen_buckets.end()) {
      continue;
    }
    seen_buckets.push_back(entry);
    const auto* slice = token_slices->Get(entry - 1);
    const uint32_t end = slice->begin() + slice->count();
    for (uint32_t k = slice->begin(); k < end; ++k) {
      consider(token_values->Get(k));
    }
  }

  const auto* host_index = compiled->host_index();
  const auto* host_slices = host_index->slices();
  const auto* host_values = host_index->values();
  std::string_view host = request.url.host();
  while (!host.empty()) {
    if (const uint32_t entry = LookupStringIndex(host_index, host)) {
      const auto* slice = host_slices->Get(entry - 1);
      const uint32_t end = slice->begin() + slice->count();
      for (uint32_t k = slice->begin(); k < end; ++k) {
        consider(host_values->Get(k));
      }
    }
    const auto dot = host.find('.');
    if (dot == host.npos) {
      break;
    }
    host.remove_prefix(dot + 1);
  }

  if (filter) {
    decision.has_filter = true;
    decision.filter = std::string(RuleText(net_pool, filter));
    decision.important = (filter->flags() & kRuleImportant) != 0;
    decision.source_id = compiled->source_ids()->Get(filter->source())->str();
    decision.source_line = filter->line();
    decision.block = true;
  }
  if (exception) {
    decision.has_exception = true;
    decision.exception = std::string(RuleText(net_pool, exception));
    if (!filter || !(filter->flags() & kRuleImportant) ||
        (exception->flags() & kRuleImportant)) {
      decision.block = false;
    }
  }
  if (decision.block && filter && filter->extras_index() >= 0) {
    const auto* filter_extra =
        extras->Get(static_cast<size_t>(filter->extras_index()));
    if (const std::string_view redirect = StrView(filter_extra->redirect());
        !redirect.empty()) {
      decision.redirect = std::string(redirect);
      decision.block = false;
    }
    if (decision.block) {
      if (const std::string_view remove_param =
              StrView(filter_extra->remove_param());
          !remove_param.empty()) {
        std::string query;
        for (auto part : base::SplitStringPiece(request.url.query(), "&",
                                                base::KEEP_WHITESPACE,
                                                base::SPLIT_WANT_NONEMPTY)) {
          if (part.substr(0, part.find('=')) == remove_param) {
            continue;
          }
          if (!query.empty()) {
            query += '&';
          }
          query += part;
        }
        GURL::Replacements replace;
        replace.SetQueryStr(query);
        decision.rewritten_url = request.url.ReplaceComponents(replace).spec();
        decision.block = false;
      }
    }
  }
  return decision;
}

base::DictValue Engine::Cosmetics(const GURL& document,
                                  bool include_generic) const {
  const auto* compiled = backing_->root();
  const std::string_view cos_pool =
      BytePoolView(compiled->cosmetic_text_pool());
  const auto* cos_domains = compiled->cosmetic_domains();
  const auto* cosmetics = compiled->cosmetics();
  const auto host = document.host();
  const std::vector<uint32_t> matching_domains =
      MatchingCosmeticDomains(compiled->cosmetic_host_index(), host);

  std::set<CosmeticKey> exceptions;
  std::vector<const cache::CosmeticRuleRow*> matches;
  const auto* generic_vec = compiled->generic_cosmetics();
  size_t generic_pos = include_generic ? 0 : generic_vec->size();
  size_t specific_pos = 0;
  // Walk applicable rules in their original list order. A rule reached by
  // multiple host suffixes still appears only once.
  while (generic_pos < generic_vec->size() ||
         specific_pos < matching_domains.size()) {
    const bool take_generic =
        specific_pos == matching_domains.size() ||
        (generic_pos < generic_vec->size() &&
         generic_vec->Get(generic_pos) < matching_domains[specific_pos]);
    const uint32_t index = take_generic ? generic_vec->Get(generic_pos++)
                                        : matching_domains[specific_pos++];
    const auto* rule = cosmetics->Get(index);
    if (!AppliesCosmetic(cos_domains, rule, host)) {
      continue;
    }
    if (rule->exception()) {
      exceptions.insert(KeyOf(cos_pool, rule));
    } else {
      matches.push_back(rule);
    }
  }

  base::ListValue selectors, procedural;
  for (const auto* rule : matches) {
    if (exceptions.contains(KeyOf(cos_pool, rule))) {
      continue;
    }
    if (rule->op_kind() == 0) {
      if (selectors.size() < kMaxGenericCosmeticSelectors) {
        selectors.Append(CosmeticSelector(cos_pool, rule));
      }
    } else if (procedural.size() < kMaxCosmeticProcedural) {
      procedural.Append(ProceduralDict(cos_pool, rule));
    }
    if (selectors.size() == kMaxGenericCosmeticSelectors &&
        procedural.size() == kMaxCosmeticProcedural) {
      break;
    }
  }
  base::DictValue result;
  result.Set("selectors", std::move(selectors));
  result.Set("procedural", std::move(procedural));
  return result;
}

void Engine::CosmeticsCss(const GURL& document,
                          bool include_generic,
                          std::string* out_css,
                          base::ListValue* out_procedural) const {
  out_css->clear();
  out_procedural->clear();
  const auto host = document.host();
  if (host.empty()) {
    return;
  }
  const auto* compiled = backing_->root();
  const std::string_view cos_pool =
      BytePoolView(compiled->cosmetic_text_pool());
  const auto* cos_domains = compiled->cosmetic_domains();
  const auto* cosmetics = compiled->cosmetics();
  const std::vector<uint32_t> matching_domains =
      MatchingCosmeticDomains(compiled->cosmetic_host_index(), host);

  // Check only domain-specific and conditional (~domain / #@#) generic rules
  // first; on >99% of hosts there are zero #@# exceptions, allowing us to
  // append the prebuilt unconditional generic sheet in a single memcpy instead
  // of scanning ~29k generic rules on the UI thread.
  std::set<CosmeticKey> exceptions;
  std::vector<const cache::CosmeticRuleRow*> conditional_matches;
  const auto* cond_vec = compiled->conditional_generic_cosmetics();
  size_t cond_pos = include_generic ? 0 : cond_vec->size();
  size_t spec_pos = 0;
  while (cond_pos < cond_vec->size() || spec_pos < matching_domains.size()) {
    const bool take_cond =
        spec_pos == matching_domains.size() ||
        (cond_pos < cond_vec->size() &&
         cond_vec->Get(cond_pos) < matching_domains[spec_pos]);
    const uint32_t index = take_cond ? cond_vec->Get(cond_pos++)
                                     : matching_domains[spec_pos++];
    const auto* rule = cosmetics->Get(index);
    if (!AppliesCosmetic(cos_domains, rule, host)) {
      continue;
    }
    if (rule->exception()) {
      exceptions.insert(KeyOf(cos_pool, rule));
    } else {
      conditional_matches.push_back(rule);
    }
  }

  if (!exceptions.empty()) {
    auto full = Cosmetics(document, include_generic);
    if (const auto* selectors = full.FindList("selectors")) {
      out_css->reserve(selectors->size() * 44);
      for (const auto& entry : *selectors) {
        if (const auto* sel = entry.GetIfString();
            sel && SafeSheetSelector(*sel)) {
          out_css->append(*sel);
          out_css->append("{display:none!important}\n");
        }
      }
    }
    if (auto* proc = full.FindList("procedural")) {
      *out_procedural = std::move(*proc);
    }
    return;
  }

  size_t css_count = 0;
  for (const auto* rule : conditional_matches) {
    if (include_generic &&
        HasUnconditionalGenericException(compiled, cos_pool,
                                         KeyOf(cos_pool, rule))) {
      continue;
    }
    if (rule->op_kind() == 0) {
      const std::string_view sel = CosmeticSelector(cos_pool, rule);
      if (css_count < kMaxGenericCosmeticSelectors && SafeSheetSelector(sel)) {
        out_css->append(sel);
        out_css->append("{display:none!important}\n");
        ++css_count;
      }
    } else if (out_procedural->size() < kMaxCosmeticProcedural) {
      out_procedural->Append(ProceduralDict(cos_pool, rule));
    }
  }
  if (include_generic) {
    const auto* offsets = compiled->unconditional_generic_offsets();
    const size_t avail_generic = offsets->size() - 1;
    const size_t take =
        std::min(kMaxGenericCosmeticSelectors - css_count, avail_generic);
    if (take > 0) {
      const size_t bytes = offsets->Get(take);
      out_css->append(
          compiled->unconditional_generic_css()->string_view().substr(0,
                                                                      bytes));
    }
    for (uint32_t idx : *compiled->unconditional_generic_procedural()) {
      if (out_procedural->size() >= kMaxCosmeticProcedural) {
        break;
      }
      out_procedural->Append(ProceduralDict(cos_pool, cosmetics->Get(idx)));
    }
  }
}

void Engine::CosmeticsSplit(const GURL& document,
                            bool include_generic,
                            SplitCosmetics* out) const {
  out->specific_css.clear();
  out->max_generic_count = 0;
  out->generic_exceptions.clear();
  out->procedural.clear();
  const auto host = document.host();
  if (host.empty()) {
    return;
  }
  const auto* compiled = backing_->root();
  const std::string_view cos_pool =
      BytePoolView(compiled->cosmetic_text_pool());
  const auto* cos_domains = compiled->cosmetic_domains();
  const auto* cosmetics = compiled->cosmetics();
  const std::vector<uint32_t> matching_domains =
      MatchingCosmeticDomains(compiled->cosmetic_host_index(), host);

  std::set<CosmeticKey> host_exceptions;
  std::vector<const cache::CosmeticRuleRow*> conditional_matches;
  const auto* cond_vec = compiled->conditional_generic_cosmetics();
  size_t cond_pos = include_generic ? 0 : cond_vec->size();
  size_t spec_pos = 0;
  while (cond_pos < cond_vec->size() || spec_pos < matching_domains.size()) {
    const bool take_cond =
        spec_pos == matching_domains.size() ||
        (cond_pos < cond_vec->size() &&
         cond_vec->Get(cond_pos) < matching_domains[spec_pos]);
    const uint32_t index = take_cond ? cond_vec->Get(cond_pos++)
                                     : matching_domains[spec_pos++];
    const auto* rule = cosmetics->Get(index);
    if (!AppliesCosmetic(cos_domains, rule, host)) {
      continue;
    }
    if (rule->exception()) {
      host_exceptions.insert(KeyOf(cos_pool, rule));
    } else {
      conditional_matches.push_back(rule);
    }
  }

  size_t specific_css_count = 0;
  for (const auto* rule : conditional_matches) {
    const CosmeticKey key = KeyOf(cos_pool, rule);
    if ((include_generic &&
         HasUnconditionalGenericException(compiled, cos_pool, key)) ||
        host_exceptions.contains(key)) {
      continue;
    }
    if (rule->op_kind() == 0) {
      const std::string_view sel = CosmeticSelector(cos_pool, rule);
      if (specific_css_count < kMaxGenericCosmeticSelectors &&
          SafeSheetSelector(sel)) {
        out->specific_css.append(sel);
        out->specific_css.append("{display:none!important}\n");
        ++specific_css_count;
      }
    } else if (out->procedural.size() < kMaxCosmeticProcedural) {
      out->procedural.Append(ProceduralDict(cos_pool, rule));
    }
  }

  if (!include_generic) {
    return;
  }

  out->max_generic_count = static_cast<uint32_t>(
      std::min<size_t>(kMaxGenericCosmeticSelectors - specific_css_count,
                       compiled->generic_total_count()));
  if (!host_exceptions.empty()) {
    out->generic_exceptions.reserve(host_exceptions.size());
    for (const auto& [sel, op, val] : host_exceptions) {
      if (op.empty()) {
        out->generic_exceptions.emplace_back(sel);
      }
    }
  }
  for (uint32_t idx : *compiled->unconditional_generic_procedural()) {
    if (out->procedural.size() >= kMaxCosmeticProcedural) {
      break;
    }
    const auto* rule = cosmetics->Get(idx);
    if (!host_exceptions.empty() &&
        host_exceptions.contains(KeyOf(cos_pool, rule))) {
      continue;
    }
    out->procedural.Append(ProceduralDict(cos_pool, rule));
  }
}

Engine::GenericCosmeticData Engine::generic_cosmetic_data() const {
  GenericCosmeticData data;
  const auto* compiled = backing_->root();
  const std::string_view cos_pool =
      BytePoolView(compiled->cosmetic_text_pool());
  const auto* cosmetics = compiled->cosmetics();
  data.total_count = compiled->generic_total_count();
  data.unindexed_css = compiled->generic_unindexed_css()->str();
  const auto* indexed = compiled->generic_indexed();
  data.indexed_rules.reserve(indexed->size());
  for (const auto* item : *indexed) {
    const std::string_view sel =
        CosmeticSelector(cos_pool, cosmetics->Get(item->cosmetic_index()));
    const std::string_view tok =
        sel.substr(item->token_begin(), item->token_size());
    data.indexed_rules.push_back(
        {item->rank(), item->is_id(), std::string(tok), std::string(sel)});
  }
  const auto* unindexed = compiled->generic_unindexed();
  data.unindexed_rules.reserve(unindexed->size());
  for (const auto* item : *unindexed) {
    data.unindexed_rules.push_back(
        {item->rank(), std::string(CosmeticSelector(
                           cos_pool, cosmetics->Get(item->cosmetic_index())))});
  }
  return data;
}

base::ListValue Engine::RegexDiagnostics() const {
  base::ListValue result;
  const auto* compiled = backing_->root();
  const std::string_view net_pool = BytePoolView(compiled->network_text_pool());
  const auto* network_rules = compiled->network_rules();
  const auto* extras = compiled->network_rule_extras();
  const size_t limit =
      std::min<size_t>(network_rules->size(), Backing::kTrackedRuleUses);
  for (size_t i = 0; i < limit; ++i) {
    const auto* rule = network_rules->Get(i);
    const cache::NetworkRuleExtra* extra =
        rule->extras_index() >= 0
            ? extras->Get(static_cast<size_t>(rule->extras_index()))
            : nullptr;
    const bool compiled_re = extra && extra->regex_index() >= 0;
    base::DictValue row;
    row.Set("id", static_cast<int>(i));
    row.Set("usageCount",
            static_cast<double>(
                backing_->rule_uses[i].load(std::memory_order_relaxed)));
    // Only a /regex/ rule has a program; any other is matched as written.
    row.Set("regex", compiled_re ? extra->regex_pattern()->string_view()
                                 : RuleText(net_pool, rule));
    row.Set("compiled", compiled_re);
    result.Append(std::move(row));
  }
  return result;
}

bool ValidSubscriptionURL(const GURL& url) {
  if (!url.SchemeIs("https") || url.has_username() || url.has_password() ||
      url.has_ref() || !url.has_host() || url.host() == "localhost" ||
      base::EndsWith(url.host(), ".localhost") ||
      base::EndsWith(url.host(), ".local")) {
    return false;
  }
  net::IPAddress ip;
  if (ip.AssignFromIPLiteral(url.HostNoBrackets()) &&
      !ip.IsPubliclyRoutable()) {
    return false;
  }
  return true;
}

namespace {

bool ExtractGenericCosmeticTokenSpan(std::string_view orig_selector,
                                     bool* out_is_id,
                                     uint16_t* out_begin,
                                     uint16_t* out_size) {
  const std::string_view trim_leading =
      base::TrimWhitespaceASCII(orig_selector, base::TRIM_LEADING);
  const size_t leading_offset = orig_selector.size() - trim_leading.size();
  const std::string_view selector =
      base::TrimWhitespaceASCII(trim_leading, base::TRIM_TRAILING);
  if (!SafeSheetSelector(selector)) {
    return false;
  }

  // Pass 1: reject top-level selector lists (',') and locate the rightmost
  // top-level combinator outside quotes, parentheses, and brackets.
  char quote = 0;
  int parens = 0;
  int brackets = 0;
  size_t last_combinator = std::string_view::npos;
  for (size_t i = 0; i < selector.size(); ++i) {
    const char c = selector[i];
    if (quote) {
      if (c == '\\') {
        ++i;
      } else if (c == quote) {
        quote = 0;
      }
      continue;
    }
    if (c == '\\') {
      if (parens == 0 && brackets == 0) {
        return false;
      }
      ++i;
      continue;
    }
    if (c == '"' || c == '\'') {
      quote = c;
    } else if (c == '(') {
      ++parens;
    } else if (c == ')') {
      --parens;
    } else if (c == '[') {
      ++brackets;
    } else if (c == ']') {
      --brackets;
    } else if (parens == 0 && brackets == 0) {
      if (c == ',') {
        return false;
      }
      if (c == '|' && i + 1 < selector.size() && selector[i + 1] == '|') {
        return false;
      }
      if (c == ' ' || c == '\t' || c == '\f' || c == '>' || c == '+' ||
          c == '~') {
        last_combinator = i;
      }
    }
  }

  const size_t raw_right_offset =
      last_combinator == std::string_view::npos ? 0 : last_combinator + 1;
  const std::string_view raw_right = selector.substr(raw_right_offset);
  const std::string_view right_trim_leading =
      base::TrimWhitespaceASCII(raw_right, base::TRIM_LEADING);
  const size_t right_offset =
      leading_offset + raw_right_offset +
      (raw_right.size() - right_trim_leading.size());
  const std::string_view rightmost =
      base::TrimWhitespaceASCII(right_trim_leading, base::TRIM_TRAILING);
  if (rightmost.empty()) {
    return false;
  }

  const auto is_ident_start_char = [](char c) {
    return base::IsAsciiAlpha(c) || c == '_' ||
           static_cast<unsigned char>(c) >= 0x80;
  };
  const auto is_ident_char = [](char c) {
    return base::IsAsciiAlphaNumeric(c) || c == '_' || c == '-' ||
           static_cast<unsigned char>(c) >= 0x80;
  };
  const auto valid_ident_start = [&](size_t pos) {
    if (pos >= rightmost.size()) {
      return false;
    }
    const char c0 = rightmost[pos];
    if (is_ident_start_char(c0)) {
      return true;
    }
    if (c0 == '-' && pos + 1 < rightmost.size()) {
      const char c1 = rightmost[pos + 1];
      return c1 == '-' || is_ident_start_char(c1);
    }
    return false;
  };

  // Pass 2: extract the most selective unescaped #id (preferred) or longest
  // .class at top level of the rightmost compound selector. Any CSS escape,
  // ::slotted, ::part, or malformed #/. token routes conservatively to
  // unindexed_css.
  quote = 0;
  parens = 0;
  brackets = 0;
  size_t best_id_begin = 0, best_id_size = 0;
  size_t best_class_begin = 0, best_class_size = 0;
  for (size_t i = 0; i < rightmost.size(); ++i) {
    const char c = rightmost[i];
    if (quote) {
      if (c == '\\') {
        ++i;
      } else if (c == quote) {
        quote = 0;
      }
      continue;
    }
    if (c == '\\') {
      if (parens == 0 && brackets == 0) {
        return false;
      }
      ++i;
      continue;
    }
    if (c == '"' || c == '\'') {
      quote = c;
    } else if (c == '(') {
      ++parens;
    } else if (c == ')') {
      --parens;
    } else if (c == '[') {
      ++brackets;
    } else if (c == ']') {
      --brackets;
    } else if (parens == 0 && brackets == 0) {
      if (c == ':' && i + 1 < rightmost.size() && rightmost[i + 1] == ':') {
        size_t j = i + 2;
        while (j < rightmost.size() && is_ident_char(rightmost[j])) {
          ++j;
        }
        const std::string_view pseudo = rightmost.substr(i + 2, j - (i + 2));
        if (base::EqualsCaseInsensitiveASCII(pseudo, "slotted") ||
            base::EqualsCaseInsensitiveASCII(pseudo, "part")) {
          return false;
        }
        i = j - 1;
      } else if (c == '#' || c == '.') {
        if (!valid_ident_start(i + 1)) {
          return false;
        }
        size_t j = i + 1;
        while (j < rightmost.size() && is_ident_char(rightmost[j])) {
          ++j;
        }
        if (j < rightmost.size() && rightmost[j] == '\\') {
          return false;
        }
        const std::string_view ident = rightmost.substr(i + 1, j - (i + 1));
        if (ident.empty() || !base::IsStringUTF8(ident)) {
          return false;
        }
        if (c == '#') {
          if (ident.size() > best_id_size) {
            best_id_begin = right_offset + i + 1;
            best_id_size = ident.size();
          }
        } else {
          if (ident.size() > best_class_size) {
            best_class_begin = right_offset + i + 1;
            best_class_size = ident.size();
          }
        }
        i = j - 1;
      }
    }
  }

  if (best_id_size > 0) {
    *out_is_id = true;
    *out_begin = static_cast<uint16_t>(best_id_begin);
    *out_size = static_cast<uint16_t>(best_id_size);
    return true;
  }
  if (best_class_size > 0) {
    *out_is_id = false;
    *out_begin = static_cast<uint16_t>(best_class_begin);
    *out_size = static_cast<uint16_t>(best_class_size);
    return true;
  }
  return false;
}

}  // namespace

bool ExtractGenericCosmeticToken(std::string_view selector,
                                 bool* out_is_id,
                                 std::string* out_token) {
  uint16_t begin = 0;
  uint16_t size = 0;
  if (!ExtractGenericCosmeticTokenSpan(selector, out_is_id, &begin, &size)) {
    return false;
  }
  *out_token = std::string(selector.substr(begin, size));
  return true;
}

}  // namespace aux_adblock
