// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// Compile filter lists and evaluate network requests against the resulting rules.
#ifndef COMPONENTS_AUX_ADBLOCK_ENGINE_H_
#define COMPONENTS_AUX_ADBLOCK_ENGINE_H_
#include <cstdint>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

#include "base/values.h"
#include "url/gurl.h"

namespace base {
class FilePath;
class MemoryMappedFile;
}  // namespace base
namespace aux_adblock {
struct Source {
  std::string id, text;
};
struct Request {
  GURL url, initiator;
  std::string type, method = "GET";
  bool third_party = false;
};
struct Decision {
  bool block = false, important = false, has_filter = false,
       has_exception = false;
  std::string filter, exception, redirect, rewritten_url, source_id;
  int source_line = 0;
  base::DictValue ToValue() const;
};
class Engine {
 public:
  struct Build {
    std::shared_ptr<const Engine> engine;
    std::string sources_key;
    size_t flatbuffer_size = 0;
    bool cache_hit = false;
  };

  static std::shared_ptr<const Engine> Compile(
      const std::vector<Source>& sources);
  // Blocking. The engine already compiled from these exact sources while any
  // holder keeps it alive, else a new one: profiles with the same lists share
  // one. Its usage counts are then shared too. With `rebuild`, always a new
  // one, which later callers with the same sources then share.
  static std::shared_ptr<const Engine> CompileShared(
      const std::vector<Source>& sources,
      bool rebuild);
  static Build LoadOrCompile(const std::vector<Source>& sources,
                             const base::FilePath& cache_file,
                             bool rebuild);
  size_t SaveCache(std::string_view sources_key,
                   const base::FilePath& cache_file) const;
  ~Engine();
  Engine(const Engine&) = delete;
  Engine& operator=(const Engine&) = delete;
  struct GenericCosmeticData {
    struct IndexedRule {
      uint32_t index = 0;
      bool is_id = false;
      std::string token;
      std::string selector;
    };
    struct UnindexedRule {
      uint32_t index = 0;
      std::string selector;
    };
    GenericCosmeticData();
    ~GenericCosmeticData();
    GenericCosmeticData(GenericCosmeticData&&);
    GenericCosmeticData& operator=(GenericCosmeticData&&);
    uint32_t total_count = 0;
    std::string unindexed_css;
    std::vector<IndexedRule> indexed_rules;
    std::vector<UnindexedRule> unindexed_rules;
  };

  struct SplitCosmetics {
    SplitCosmetics();
    ~SplitCosmetics();
    SplitCosmetics(SplitCosmetics&&);
    SplitCosmetics& operator=(SplitCosmetics&&);
    std::string specific_css;
    uint32_t max_generic_count = 0;
    std::vector<std::string> generic_exceptions;
    base::ListValue procedural;
  };

  Decision Evaluate(const Request& request) const;
  base::DictValue Cosmetics(const GURL& document,
                            bool include_generic = true) const;
  void CosmeticsCss(const GURL& document,
                    bool include_generic,
                    std::string* out_css,
                    base::ListValue* out_procedural) const;
  void CosmeticsSplit(const GURL& document,
                      bool include_generic,
                      SplitCosmetics* out) const;
  uint32_t generic_cosmetic_count() const { return generic_cosmetic_count_; }
  GenericCosmeticData generic_cosmetic_data() const;
  base::ListValue RegexDiagnostics() const;
  size_t rule_count() const { return rule_count_; }
  size_t cosmetic_count() const { return cosmetic_count_; }
  // The estimate the compile limit is checked against.
  size_t compiled_bytes() const { return compiled_bytes_; }
  // Rules with a compiled program: the /regex/ ones.
  size_t regex_count() const { return regex_count_; }
  bool is_memory_mapped() const;
  const base::ListValue& diagnostics() const { return diagnostics_; }

 private:
  struct Backing;
  Engine();
  static std::shared_ptr<const Engine> CompileWithKey(
      const std::vector<Source>& sources,
      std::string_view sources_key);
  static std::shared_ptr<const Engine> RestoreCache(
      std::unique_ptr<base::MemoryMappedFile> mapped,
      std::string_view expected_key,
      const std::vector<Source>& sources);
  std::unique_ptr<Backing> backing_;
  base::ListValue diagnostics_;
  size_t rule_count_ = 0;
  size_t cosmetic_count_ = 0;
  uint32_t generic_cosmetic_count_ = 0;
  size_t compiled_bytes_ = 0;
  size_t regex_count_ = 0;
};
bool ValidSubscriptionURL(const GURL& url);
// Extracts a guaranteed rightmost #id or .class token for generic cosmetic
// indexing. Returns false for any selector that must stay unconditionally
// active (selector lists, escapes, pseudo-functions without outer id/class,
// attribute/tag-only selectors, ::slotted/::part, invalid idents).
bool ExtractGenericCosmeticToken(std::string_view selector,
                                 bool* out_is_id,
                                 std::string* out_token);
}  // namespace aux_adblock
#endif
