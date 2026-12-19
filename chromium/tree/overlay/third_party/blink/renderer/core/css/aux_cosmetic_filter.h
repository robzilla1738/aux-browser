// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.

#ifndef THIRD_PARTY_BLINK_RENDERER_CORE_CSS_AUX_COSMETIC_FILTER_H_
#define THIRD_PARTY_BLINK_RENDERER_CORE_CSS_AUX_COSMETIC_FILTER_H_

#include <array>
#include <cstddef>
#include <cstdint>

#include "base/compiler_specific.h"
#include "third_party/blink/renderer/core/core_export.h"
#include "third_party/blink/renderer/core/dom/space_split_string.h"
#include "third_party/blink/renderer/platform/heap/garbage_collected.h"
#include "third_party/blink/renderer/platform/heap/member.h"
#include "third_party/blink/renderer/platform/wtf/hash_map.h"
#include "third_party/blink/renderer/platform/wtf/hash_set.h"
#include "third_party/blink/renderer/platform/wtf/text/atomic_string.h"
#include "third_party/blink/renderer/platform/wtf/text/atomic_string_hash.h"
#include "third_party/blink/renderer/platform/wtf/text/string_hash.h"
#include "third_party/blink/renderer/platform/wtf/text/wtf_string.h"
#include "third_party/blink/renderer/platform/wtf/vector.h"

namespace blink {

class Document;
class StyleEngine;
class StyleSheetContents;

// Compact 16 KB L1-resident Bloom filter (131,072 bits, k=2) keyed on
// AtomicString::Hash(). False positive rate is ~0.37% for 4.1k IDs and ~0.72%
// for 5.8k classes, with zero allocations on miss.
class AuxCosmeticBloom {
 public:
  static constexpr size_t kBitCount = 1u << 17;
  static constexpr size_t kWordCount = kBitCount / 64;
  static constexpr uint32_t kBitMask = static_cast<uint32_t>(kBitCount - 1);

  void Add(unsigned hash) {
    const uint64_t mixed =
        static_cast<uint64_t>(hash) * 0x9e3779b97f4a7c15ULL;
    const uint32_t h1 = static_cast<uint32_t>(mixed >> 47) & kBitMask;
    const uint32_t h2 = static_cast<uint32_t>(mixed >> 30) & kBitMask;
    bits_[h1 >> 6] |= uint64_t{1} << (h1 & 63u);
    bits_[h2 >> 6] |= uint64_t{1} << (h2 & 63u);
    empty_ = false;
  }

  ALWAYS_INLINE bool MayContain(unsigned hash) const {
    if (empty_) {
      return false;
    }
    const uint64_t mixed =
        static_cast<uint64_t>(hash) * 0x9e3779b97f4a7c15ULL;
    const uint32_t h1 = static_cast<uint32_t>(mixed >> 47) & kBitMask;
    const uint32_t h2 = static_cast<uint32_t>(mixed >> 30) & kBitMask;
    return (((bits_[h1 >> 6] >> (h1 & 63u)) &
             (bits_[h2 >> 6] >> (h2 & 63u))) &
            1u) != 0;
  }

  bool IsEmpty() const { return empty_; }

 private:
  std::array<uint64_t, kWordCount> bits_{};
  bool empty_ = true;
};

struct AuxCosmeticIndexedRuleInput {
  uint32_t index = 0;
  bool is_id = false;
  String token;
  String selector;
};

struct AuxCosmeticUnindexedRuleInput {
  uint32_t index = 0;
  String selector;
};

// Renderer-wide immutable index for one engine generation's unconditional
// generic cosmetic rules, shared across every frame and iframe in the process.
class CORE_EXPORT AuxCosmeticIndex final
    : public GarbageCollected<AuxCosmeticIndex> {
 public:
  struct IndexedEntry {
    uint32_t rule_index = 0;
    String selector;
  };
  struct UnindexedEntry {
    uint32_t rule_index = 0;
    String selector;
  };

  AuxCosmeticIndex(uint64_t generic_id,
                   uint32_t total_count,
                   const String& unindexed_css,
                   const Vector<AuxCosmeticIndexedRuleInput>& indexed_rules,
                   const Vector<AuxCosmeticUnindexedRuleInput>& unindexed_rules);

  uint64_t GenericId() const { return generic_id_; }
  uint32_t TotalCount() const { return total_count_; }
  const String& UnindexedCss() const { return unindexed_css_; }
  const Vector<IndexedEntry>& IndexedEntries() const {
    return indexed_entries_;
  }
  const Vector<UnindexedEntry>& UnindexedEntries() const {
    return unindexed_entries_;
  }

  const AuxCosmeticBloom& IdBloom() const { return id_bloom_; }
  const AuxCosmeticBloom& ClassBloom() const { return class_bloom_; }
  const HashMap<AtomicString, Vector<uint32_t>>& IdMap() const {
    return id_map_;
  }
  const HashMap<AtomicString, Vector<uint32_t>>& ClassMap() const {
    return class_map_;
  }

  void EnsureQuirksIndex();
  const AuxCosmeticBloom& QuirksIdBloom() const { return quirks_id_bloom_; }
  const AuxCosmeticBloom& QuirksClassBloom() const {
    return quirks_class_bloom_;
  }
  const HashMap<AtomicString, Vector<uint32_t>>& QuirksIdMap() const {
    return quirks_id_map_;
  }
  const HashMap<AtomicString, Vector<uint32_t>>& QuirksClassMap() const {
    return quirks_class_map_;
  }

  void Trace(Visitor*) const {}

 private:
  uint64_t generic_id_ = 0;
  uint32_t total_count_ = 0;
  String unindexed_css_;
  Vector<IndexedEntry> indexed_entries_;
  Vector<UnindexedEntry> unindexed_entries_;

  AuxCosmeticBloom id_bloom_;
  AuxCosmeticBloom class_bloom_;
  HashMap<AtomicString, Vector<uint32_t>> id_map_;
  HashMap<AtomicString, Vector<uint32_t>> class_map_;

  bool quirks_built_ = false;
  AuxCosmeticBloom quirks_id_bloom_;
  AuxCosmeticBloom quirks_class_bloom_;
  HashMap<AtomicString, Vector<uint32_t>> quirks_id_map_;
  HashMap<AtomicString, Vector<uint32_t>> quirks_class_map_;
};

// Per-Document token matcher attached to StyleEngine. Only activates generic
// cosmetic selectors whose rightmost #id or .class token appears in the DOM.
class CORE_EXPORT AuxDocumentCosmeticFilter final
    : public GarbageCollected<AuxDocumentCosmeticFilter> {
 public:
  AuxDocumentCosmeticFilter(AuxCosmeticIndex* index,
                            uint32_t max_generic_count,
                            bool is_quirks_mode,
                            const Vector<String>& generic_exceptions);

  uint64_t GenericId() const { return index_->GenericId(); }

  ALWAYS_INLINE void CheckId(const AtomicString& id, StyleEngine& engine) {
    StringImpl* impl = id.Impl();
    if (!impl || impl->length() == 0) {
      return;
    }
    const size_t slot = id.Hash() & (kSeenIdSlots - 1);
    if (seen_id_tokens_[slot].Impl() == impl) [[likely]] {
      return;
    }
    CheckIdSlow(id, slot, engine);
  }

  ALWAYS_INLINE void CheckClasses(const SpaceSplitString& classes,
                                  StyleEngine& engine) {
    const SpaceSplitString::Data* data = classes.SharedImmutableData();
    if (data) [[likely]] {
      const size_t slot = ClassListSlot(data);
      if (seen_class_lists_[slot].Get() == data) [[likely]] {
        return;
      }
      CheckSharedClassesSlow(data, slot, engine);
      return;
    }
    CheckUnsharedClassesSlow(classes, engine);
  }

  void ActivateOnDocument(Document& document, StyleEngine& engine);
  void FlushPendingRules(StyleEngine& engine);
  void RemoveInjectedSheets(StyleEngine& engine);

  void Trace(Visitor* visitor) const;

 private:
  static constexpr size_t kSeenClassListSlots = 256;
  static constexpr size_t kSeenClassTokenSlots = 256;
  static constexpr size_t kSeenIdSlots = 128;

  ALWAYS_INLINE static size_t ClassListSlot(
      const SpaceSplitString::Data* data) {
    const uintptr_t addr = reinterpret_cast<uintptr_t>(data);
    return ((addr >> 5) ^ (addr >> 13)) & (kSeenClassListSlots - 1);
  }

  NOINLINE void CheckIdSlow(const AtomicString& id,
                            size_t slot,
                            StyleEngine& engine);
  NOINLINE void CheckSharedClassesSlow(const SpaceSplitString::Data* data,
                                       size_t slot,
                                       StyleEngine& engine);
  NOINLINE void CheckUnsharedClassesSlow(const SpaceSplitString& classes,
                                         StyleEngine& engine);
  void CheckClassToken(const AtomicString& cls,
                       const AuxCosmeticBloom& bloom,
                       StyleEngine& engine);
  void OnIdBloomHit(const AtomicString& id, StyleEngine& engine);
  void OnClassBloomHit(const AtomicString& cls, StyleEngine& engine);
  void QueueEntries(const Vector<uint32_t>& entry_indices, StyleEngine& engine);
  void MarkDirtyDeferred(StyleEngine* engine);
  void ScanSubtree(Document& document, StyleEngine& engine);

  // Hot direct-mapped per-document caches (zero refcount/write-barrier churn on
  // hit, 100% ABA-safe via strong Member/AtomicString ownership, cleared on
  // detach/reset).
  std::array<Member<const SpaceSplitString::Data>, kSeenClassListSlots>
      seen_class_lists_;
  std::array<AtomicString, kSeenIdSlots> seen_id_tokens_;
  std::array<AtomicString, kSeenClassTokenSlots> seen_class_tokens_;

  Member<AuxCosmeticIndex> index_;
  uint32_t max_generic_count_ = 0;
  bool is_quirks_mode_ = false;
  bool deferred_dirty_scheduled_ = false;

  HashSet<String> excepted_selectors_;
  // Stored as (entry_idx + 1) because WTF::HashSet<uint32_t> reserves 0.
  HashSet<uint32_t> activated_entries_;
  Vector<uint32_t> activated_order_;
  Vector<uint32_t> pending_entries_;

  AtomicString unindexed_sheet_key_;
  Vector<AtomicString> matched_sheet_keys_;
};

// Layer 1 renderer-wide StyleSheetContents cache keyed by
// (cache_key, is_html_document, is_quirks_mode).
CORE_EXPORT StyleSheetContents* GetOrParseSharedUserStyleSheet(
    uint64_t cache_key,
    const String& source_code,
    const Document& document);

// Layer 2 renderer-wide 2-entry LRU cache of AuxCosmeticIndex instances.
CORE_EXPORT bool HasCachedAuxCosmeticIndex(uint64_t generic_id);
CORE_EXPORT uint64_t MostRecentAuxCosmeticIndexId();
CORE_EXPORT AuxCosmeticIndex* GetCachedAuxCosmeticIndex(uint64_t generic_id);
CORE_EXPORT void PutCachedAuxCosmeticIndex(
    uint64_t generic_id,
    uint32_t total_count,
    const String& unindexed_css,
    const Vector<AuxCosmeticIndexedRuleInput>& indexed_rules,
    const Vector<AuxCosmeticUnindexedRuleInput>& unindexed_rules);

// Called from CSSDefaultStyleSheets::PrepareForLeakDetection().
CORE_EXPORT void ResetAuxCosmeticCachesForLeakDetection();

}  // namespace blink

#endif  // THIRD_PARTY_BLINK_RENDERER_CORE_CSS_AUX_COSMETIC_FILTER_H_
