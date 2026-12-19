// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.

#include "third_party/blink/renderer/core/css/aux_cosmetic_filter.h"

#include "base/location.h"
#include "base/task/single_thread_task_runner.h"
#include "third_party/blink/public/platform/task_type.h"
#include "third_party/blink/renderer/core/css/parser/css_parser_context.h"
#include "third_party/blink/renderer/core/css/style_engine.h"
#include "third_party/blink/renderer/core/css/style_sheet_contents.h"
#include "third_party/blink/renderer/core/dom/container_node.h"
#include "third_party/blink/renderer/core/dom/document.h"
#include "third_party/blink/renderer/core/dom/element.h"
#include "third_party/blink/renderer/core/dom/node_traversal.h"
#include "third_party/blink/renderer/core/dom/shadow_root.h"
#include "third_party/blink/renderer/core/html/html_document.h"
#include "third_party/blink/renderer/platform/heap/collection_support/heap_vector.h"
#include "third_party/blink/renderer/platform/heap/persistent.h"
#include "third_party/blink/renderer/platform/weborigin/kurl.h"
#include "third_party/blink/renderer/platform/wtf/casting.h"
#include "third_party/blink/renderer/platform/wtf/functional.h"
#include "third_party/blink/renderer/platform/wtf/std_lib_extras.h"
#include "third_party/blink/renderer/platform/wtf/text/string_builder.h"
#include "third_party/blink/renderer/platform/wtf/wtf.h"

namespace blink {

namespace {

constexpr wtf_size_t kMaxSharedSheetCacheEntries = 16;
constexpr wtf_size_t kMaxCosmeticIndexCacheEntries = 2;
constexpr wtf_size_t kMaxIncrementalMatchedSheets = 16;
// Distinct key namespace so unindexed generic sheets never collide with
// host-specific sheet IDs in AuxSharedStyleSheetCache.
constexpr uint64_t kUnindexedSheetKeyBit = uint64_t{1} << 63;

AtomicString NextAuxCosmeticSheetKey(StringView prefix) {
  static uint64_t counter = 0;
  StringBuilder key;
  key.Append(prefix);
  key.AppendNumber(++counter);
  return AtomicString(key.ToString());
}

class AuxSharedStyleSheetCache final
    : public GarbageCollected<AuxSharedStyleSheetCache> {
 public:
  class Entry final : public GarbageCollected<Entry> {
   public:
    Entry(uint64_t cache_key,
          bool is_html_document,
          bool is_quirks_mode,
          StyleSheetContents* contents)
        : cache_key(cache_key),
          is_html_document(is_html_document),
          is_quirks_mode(is_quirks_mode),
          contents(contents) {}

    uint64_t cache_key = 0;
    bool is_html_document = false;
    bool is_quirks_mode = false;
    Member<StyleSheetContents> contents;

    void Trace(Visitor* visitor) const { visitor->Trace(contents); }
  };

  static AuxSharedStyleSheetCache& Instance() {
    DEFINE_STATIC_LOCAL(Persistent<AuxSharedStyleSheetCache>, instance,
                        (MakeGarbageCollected<AuxSharedStyleSheetCache>()));
    CHECK(IsMainThread());
    return *instance;
  }

  StyleSheetContents* GetOrParse(uint64_t cache_key,
                                 const String& source_code,
                                 const Document& document) {
    CHECK(IsMainThread());
    const bool is_html = IsA<HTMLDocument>(document);
    const bool is_quirks = document.InQuirksMode();
    if (cache_key != 0) {
      for (wtf_size_t i = 0; i < entries_.size(); ++i) {
        Entry* entry = entries_[i].Get();
        if (entry->cache_key == cache_key &&
            entry->is_html_document == is_html &&
            entry->is_quirks_mode == is_quirks) {
          if (i + 1 < entries_.size()) {
            entries_.EraseAt(i);
            entries_.push_back(entry);
          }
          return entry->contents.Get();
        }
      }
    }

    auto* parser_context = MakeGarbageCollected<CSSParserContext>(
        NullUrl(), /*origin_clean=*/true, TextEncoding(),
        is_quirks ? kHTMLQuirksMode : kHTMLStandardMode, Referrer(), is_html,
        SecureContextMode::kInsecureContext, /*world=*/nullptr,
        /*use_counter_document=*/nullptr, ResourceFetchRestriction::kNone);
    auto* parsed = MakeGarbageCollected<StyleSheetContents>(parser_context);
    parsed->ParseString(source_code);
    if (cache_key != 0 && !parsed->HasMediaQueries() &&
        parsed->ImportRules().empty()) {
      parsed->SetIsSharedUserSheet();
      if (entries_.size() >= kMaxSharedSheetCacheEntries) {
        entries_.EraseAt(0);
      }
      entries_.push_back(MakeGarbageCollected<Entry>(cache_key, is_html,
                                                     is_quirks, parsed));
    }
    return parsed;
  }

  void Clear() { entries_.clear(); }

  void Trace(Visitor* visitor) const { visitor->Trace(entries_); }

 private:
  HeapVector<Member<Entry>> entries_;
};

class AuxCosmeticIndexCache final
    : public GarbageCollected<AuxCosmeticIndexCache> {
 public:
  static AuxCosmeticIndexCache& Instance() {
    DEFINE_STATIC_LOCAL(Persistent<AuxCosmeticIndexCache>, instance,
                        (MakeGarbageCollected<AuxCosmeticIndexCache>()));
    CHECK(IsMainThread());
    return *instance;
  }

  bool Has(uint64_t generic_id) const {
    if (generic_id == 0) {
      return false;
    }
    for (const auto& entry : entries_) {
      if (entry->GenericId() == generic_id) {
        return true;
      }
    }
    return false;
  }

  uint64_t MostRecentId() const {
    return entries_.empty() ? 0 : entries_.back()->GenericId();
  }

  AuxCosmeticIndex* Get(uint64_t generic_id) {
    if (generic_id == 0) {
      return nullptr;
    }
    for (wtf_size_t i = 0; i < entries_.size(); ++i) {
      if (entries_[i]->GenericId() == generic_id) {
        AuxCosmeticIndex* hit = entries_[i].Get();
        if (i + 1 < entries_.size()) {
          entries_.EraseAt(i);
          entries_.push_back(hit);
        }
        return hit;
      }
    }
    return nullptr;
  }

  void Put(AuxCosmeticIndex* index) {
    if (!index || index->GenericId() == 0) {
      return;
    }
    for (wtf_size_t i = 0; i < entries_.size(); ++i) {
      if (entries_[i]->GenericId() == index->GenericId()) {
        entries_.EraseAt(i);
        break;
      }
    }
    while (entries_.size() >= kMaxCosmeticIndexCacheEntries) {
      entries_.EraseAt(0);
    }
    entries_.push_back(index);
  }

  void Clear() { entries_.clear(); }

  void Trace(Visitor* visitor) const { visitor->Trace(entries_); }

 private:
  HeapVector<Member<AuxCosmeticIndex>> entries_;
};

void ScanContainerSubtree(ContainerNode& root,
                          AuxDocumentCosmeticFilter& filter,
                          StyleEngine& engine) {
  for (Node& node : NodeTraversal::DescendantsOf(root)) {
    if (auto* element = DynamicTo<Element>(node)) {
      if (element->HasID()) {
        filter.CheckId(element->IdForStyleResolution(), engine);
      }
      if (element->HasClass()) {
        filter.CheckClasses(element->ClassNames(), engine);
      }
    }
    if (ShadowRoot* shadow_root = node.GetShadowRoot()) {
      ScanContainerSubtree(*shadow_root, filter, engine);
    }
  }
}

}  // namespace

AuxCosmeticIndex::AuxCosmeticIndex(
    uint64_t generic_id,
    uint32_t total_count,
    const String& unindexed_css,
    const Vector<AuxCosmeticIndexedRuleInput>& indexed_rules,
    const Vector<AuxCosmeticUnindexedRuleInput>& unindexed_rules)
    : generic_id_(generic_id),
      total_count_(total_count),
      unindexed_css_(unindexed_css) {
  indexed_entries_.reserve(indexed_rules.size());
  for (const auto& rule : indexed_rules) {
    if (rule.token.empty() || rule.selector.empty()) {
      continue;
    }
    const uint32_t entry_idx = static_cast<uint32_t>(indexed_entries_.size());
    indexed_entries_.push_back(IndexedEntry{rule.index, rule.selector});
    const AtomicString token(rule.token);
    if (rule.is_id) {
      id_bloom_.Add(token.Hash());
      auto add_result = id_map_.insert(token, Vector<uint32_t>());
      add_result.stored_value->value.push_back(entry_idx);
    } else {
      class_bloom_.Add(token.Hash());
      auto add_result = class_map_.insert(token, Vector<uint32_t>());
      add_result.stored_value->value.push_back(entry_idx);
    }
  }
  unindexed_entries_.reserve(unindexed_rules.size());
  for (const auto& rule : unindexed_rules) {
    if (rule.selector.empty()) {
      continue;
    }
    unindexed_entries_.push_back(UnindexedEntry{rule.index, rule.selector});
  }
}

void AuxCosmeticIndex::EnsureQuirksIndex() {
  if (quirks_built_) {
    return;
  }
  quirks_built_ = true;
  for (const auto& entry : id_map_) {
    const AtomicString lowered = entry.key.ToAsciiLower();
    if (lowered.empty()) {
      continue;
    }
    quirks_id_bloom_.Add(lowered.Hash());
    auto add_result = quirks_id_map_.insert(lowered, Vector<uint32_t>());
    add_result.stored_value->value.append_range(entry.value);
  }
  for (const auto& entry : class_map_) {
    const AtomicString lowered = entry.key.ToAsciiLower();
    if (lowered.empty()) {
      continue;
    }
    quirks_class_bloom_.Add(lowered.Hash());
    auto add_result = quirks_class_map_.insert(lowered, Vector<uint32_t>());
    add_result.stored_value->value.append_range(entry.value);
  }
}

AuxDocumentCosmeticFilter::AuxDocumentCosmeticFilter(
    AuxCosmeticIndex* index,
    uint32_t max_generic_count,
    bool is_quirks_mode,
    const Vector<String>& generic_exceptions)
    : index_(index),
      max_generic_count_(max_generic_count),
      is_quirks_mode_(is_quirks_mode) {
  if (is_quirks_mode_) {
    index_->EnsureQuirksIndex();
  }
  for (const String& selector : generic_exceptions) {
    if (!selector.empty()) {
      excepted_selectors_.insert(selector);
    }
  }
}

void AuxDocumentCosmeticFilter::ActivateOnDocument(Document& document,
                                                   StyleEngine& engine) {
  if (!index_->UnindexedEntries().empty()) {
    const bool use_shared_unindexed =
        excepted_selectors_.empty() &&
        max_generic_count_ >= index_->TotalCount() &&
        !index_->UnindexedCss().empty();
    if (use_shared_unindexed) {
      StyleSheetContents* shared = GetOrParseSharedUserStyleSheet(
          kUnindexedSheetKeyBit | index_->GenericId(), index_->UnindexedCss(),
          document);
      unindexed_sheet_key_ = NextAuxCosmeticSheetKey("aux-cosmetic-u-");
      engine.InjectSheet(unindexed_sheet_key_, shared, WebCssOrigin::kUser);
    } else {
      StringBuilder filtered_css;
      for (const auto& rule : index_->UnindexedEntries()) {
        if (rule.rule_index >= max_generic_count_) {
          continue;
        }
        if (!excepted_selectors_.empty() &&
            excepted_selectors_.Contains(rule.selector)) {
          continue;
        }
        filtered_css.Append(rule.selector);
        filtered_css.Append("{display:none!important}\n");
      }
      if (!filtered_css.empty()) {
        auto* parsed = MakeGarbageCollected<StyleSheetContents>(
            MakeGarbageCollected<CSSParserContext>(document));
        parsed->ParseString(filtered_css.ToString());
        unindexed_sheet_key_ = NextAuxCosmeticSheetKey("aux-cosmetic-u-");
        engine.InjectSheet(unindexed_sheet_key_, parsed, WebCssOrigin::kUser);
      }
    }
  }
  ScanSubtree(document, engine);
}

void AuxDocumentCosmeticFilter::ScanSubtree(Document& document,
                                            StyleEngine& engine) {
  ScanContainerSubtree(document, *this, engine);
}

void AuxDocumentCosmeticFilter::CheckIdSlow(const AtomicString& id,
                                            size_t slot,
                                            StyleEngine& engine) {
  seen_id_tokens_[slot] = id;
  const AuxCosmeticBloom& bloom =
      is_quirks_mode_ ? index_->QuirksIdBloom() : index_->IdBloom();
  if (bloom.MayContain(id.Hash())) [[unlikely]] {
    OnIdBloomHit(id, engine);
  }
}

void AuxDocumentCosmeticFilter::CheckClassToken(const AtomicString& cls,
                                                const AuxCosmeticBloom& bloom,
                                                StyleEngine& engine) {
  StringImpl* impl = cls.Impl();
  if (!impl || impl->length() == 0) {
    return;
  }
  const uint32_t hash = cls.Hash();
  const size_t tok_slot = hash & (kSeenClassTokenSlots - 1);
  if (seen_class_tokens_[tok_slot].Impl() == impl) [[likely]] {
    return;
  }
  seen_class_tokens_[tok_slot] = cls;
  if (bloom.MayContain(hash)) [[unlikely]] {
    OnClassBloomHit(cls, engine);
  }
}

void AuxDocumentCosmeticFilter::CheckSharedClassesSlow(
    const SpaceSplitString::Data* data,
    size_t slot,
    StyleEngine& engine) {
  const AuxCosmeticBloom& bloom =
      is_quirks_mode_ ? index_->QuirksClassBloom() : index_->ClassBloom();
  if (!bloom.IsEmpty()) {
    for (const AtomicString& cls : *data) {
      CheckClassToken(cls, bloom, engine);
    }
  }
  seen_class_lists_[slot] = data;
}

void AuxDocumentCosmeticFilter::CheckUnsharedClassesSlow(
    const SpaceSplitString& classes,
    StyleEngine& engine) {
  const wtf_size_t count = classes.size();
  if (count == 0) {
    return;
  }
  const AuxCosmeticBloom& bloom =
      is_quirks_mode_ ? index_->QuirksClassBloom() : index_->ClassBloom();
  if (bloom.IsEmpty()) {
    return;
  }
  for (wtf_size_t i = 0; i < count; ++i) {
    CheckClassToken(classes[i], bloom, engine);
  }
}

void AuxDocumentCosmeticFilter::OnIdBloomHit(const AtomicString& id,
                                             StyleEngine& engine) {
  const auto& map = is_quirks_mode_ ? index_->QuirksIdMap() : index_->IdMap();
  auto it = map.find(id);
  if (it != map.end()) {
    QueueEntries(it->value, engine);
  }
}

void AuxDocumentCosmeticFilter::OnClassBloomHit(const AtomicString& cls,
                                                StyleEngine& engine) {
  const auto& map =
      is_quirks_mode_ ? index_->QuirksClassMap() : index_->ClassMap();
  auto it = map.find(cls);
  if (it != map.end()) {
    QueueEntries(it->value, engine);
  }
}

void AuxDocumentCosmeticFilter::QueueEntries(
    const Vector<uint32_t>& entry_indices,
    StyleEngine& engine) {
  bool added = false;
  const auto& entries = index_->IndexedEntries();
  for (uint32_t entry_idx : entry_indices) {
    if (entry_idx >= entries.size()) {
      continue;
    }
    const auto& entry = entries[entry_idx];
    if (entry.rule_index >= max_generic_count_) {
      continue;
    }
    if (!excepted_selectors_.empty() &&
        excepted_selectors_.Contains(entry.selector)) {
      continue;
    }
    if (!activated_entries_.insert(entry_idx + 1).is_new_entry) {
      continue;
    }
    activated_order_.push_back(entry_idx);
    pending_entries_.push_back(entry_idx);
    added = true;
  }
  if (!added) {
    return;
  }
  Document& document = engine.GetDocument();
  if (document.InStyleRecalc()) [[unlikely]] {
    if (!deferred_dirty_scheduled_) {
      deferred_dirty_scheduled_ = true;
      document.GetTaskRunner(TaskType::kInternalDefault)
          ->PostTask(FROM_HERE,
                     BindOnce(&AuxDocumentCosmeticFilter::MarkDirtyDeferred,
                              WrapWeakPersistent(this),
                              WrapWeakPersistent(&engine)));
    }
  } else {
    engine.MarkUserStyleDirty();
  }
}

void AuxDocumentCosmeticFilter::MarkDirtyDeferred(StyleEngine* engine) {
  deferred_dirty_scheduled_ = false;
  if (engine && engine->GetAuxCosmeticFilter() == this &&
      !pending_entries_.empty() && engine->GetDocument().IsActive()) {
    engine->MarkUserStyleDirty();
  }
}

void AuxDocumentCosmeticFilter::FlushPendingRules(StyleEngine& engine) {
  if (pending_entries_.empty()) {
    return;
  }
  const auto& entries = index_->IndexedEntries();
  StringBuilder css;
  if (matched_sheet_keys_.size() >= kMaxIncrementalMatchedSheets) {
    for (const AtomicString& key : matched_sheet_keys_) {
      engine.RemoveInjectedUserSheetQuiet(key);
    }
    matched_sheet_keys_.clear();
    for (uint32_t entry_idx : activated_order_) {
      css.Append(entries[entry_idx].selector);
      css.Append("{display:none!important}\n");
    }
  } else {
    for (uint32_t entry_idx : pending_entries_) {
      css.Append(entries[entry_idx].selector);
      css.Append("{display:none!important}\n");
    }
  }
  pending_entries_.clear();
  if (css.empty()) {
    return;
  }
  auto* parsed = MakeGarbageCollected<StyleSheetContents>(
      MakeGarbageCollected<CSSParserContext>(engine.GetDocument()));
  parsed->ParseString(css.ToString());
  const AtomicString key = NextAuxCosmeticSheetKey("aux-cosmetic-m-");
  matched_sheet_keys_.push_back(key);
  engine.AppendInjectedUserSheetQuiet(key, parsed);
}

void AuxDocumentCosmeticFilter::RemoveInjectedSheets(StyleEngine& engine) {
  if (!unindexed_sheet_key_.empty()) {
    engine.RemoveInjectedSheet(unindexed_sheet_key_, WebCssOrigin::kUser);
    unindexed_sheet_key_ = g_null_atom;
  }
  for (const AtomicString& key : matched_sheet_keys_) {
    engine.RemoveInjectedSheet(key, WebCssOrigin::kUser);
  }
  matched_sheet_keys_.clear();
  pending_entries_.clear();
  seen_class_lists_.fill(nullptr);
  seen_class_tokens_.fill(g_null_atom);
  seen_id_tokens_.fill(g_null_atom);
}

void AuxDocumentCosmeticFilter::Trace(Visitor* visitor) const {
  visitor->Trace(index_);
  for (const Member<const SpaceSplitString::Data>& entry : seen_class_lists_) {
    visitor->Trace(entry);
  }
}

StyleSheetContents* GetOrParseSharedUserStyleSheet(uint64_t cache_key,
                                                   const String& source_code,
                                                   const Document& document) {
  return AuxSharedStyleSheetCache::Instance().GetOrParse(cache_key, source_code,
                                                         document);
}

bool HasCachedAuxCosmeticIndex(uint64_t generic_id) {
  return AuxCosmeticIndexCache::Instance().Has(generic_id);
}

uint64_t MostRecentAuxCosmeticIndexId() {
  return AuxCosmeticIndexCache::Instance().MostRecentId();
}

AuxCosmeticIndex* GetCachedAuxCosmeticIndex(uint64_t generic_id) {
  return AuxCosmeticIndexCache::Instance().Get(generic_id);
}

void PutCachedAuxCosmeticIndex(
    uint64_t generic_id,
    uint32_t total_count,
    const String& unindexed_css,
    const Vector<AuxCosmeticIndexedRuleInput>& indexed_rules,
    const Vector<AuxCosmeticUnindexedRuleInput>& unindexed_rules) {
  if (generic_id == 0) {
    return;
  }
  auto* index = MakeGarbageCollected<AuxCosmeticIndex>(
      generic_id, total_count, unindexed_css, indexed_rules, unindexed_rules);
  AuxCosmeticIndexCache::Instance().Put(index);
}

void ResetAuxCosmeticCachesForLeakDetection() {
  AuxSharedStyleSheetCache::Instance().Clear();
  AuxCosmeticIndexCache::Instance().Clear();
}

}  // namespace blink
