// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include <array>
#include <iostream>
#include <optional>
#include <thread>

#include "base/check.h"
#include "base/compiler_specific.h"
#include "base/containers/span.h"
#include "base/files/file.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/strings/string_util.h"
#include "base/strings/string_view_util.h"
#include "base/time/time.h"
#include "build/build_config.h"
#include "components/aux_adblock/engine.h"
#include "crypto/hash.h"
#include "third_party/re2/src/re2/re2.h"

#if BUILDFLAG(IS_POSIX)
#include <unistd.h>
#endif
// The expression the engine compiled for every ordinary pattern before it
// matched them from their text: the reference the matcher must agree with.
std::string ReferenceRegex(std::string_view pattern) {
  if (pattern.size() > 2 && pattern.front() == '/' && pattern.back() == '/') {
    return std::string(pattern.substr(1, pattern.size() - 2));
  }
  std::string regex;
  if (pattern.starts_with("||")) {
    regex = "^[a-zA-Z][a-zA-Z0-9+.-]*://(?:[^/?#]*\\.)?";
    pattern.remove_prefix(2);
  } else if (pattern.starts_with('|')) {
    regex = "^";
    pattern.remove_prefix(1);
  }
  for (size_t i = 0; i < pattern.size(); ++i) {
    const char c = pattern[i];
    if (c == '*') {
      regex += ".*";
    } else if (c == '^') {
      regex += "(?:[^A-Za-z0-9_.%-]|$)";
    } else if (c == '|' && i + 1 == pattern.size()) {
      regex += "$";
    } else {
      if (std::string_view(".[](){}+?\\$|").find(c) != std::string_view::npos) {
        regex += '\\';
      }
      regex += c;
    }
  }
  return regex;
}
// Compiles `pattern` alone and checks every URL against the reference.
// Returns how many pairs were compared.
size_t CheckEquivalent(const std::string& pattern, bool match_case,
                       const std::vector<std::string>& urls) {
  RE2::Options options;
  options.set_log_errors(false);
  options.set_case_sensitive(match_case);
  RE2 reference(ReferenceRegex(pattern), options);
  if (!reference.ok()) return 0;
  const auto engine = aux_adblock::Engine::Compile(
      {{"equivalence", pattern + (match_case ? "$match-case" : "")}});
  if (engine->rule_count() != 1) return 0;
  std::optional<std::string> whole_site;
  if (pattern.starts_with("||") && pattern.ends_with('^')) {
    const auto host = std::string_view(pattern).substr(2, pattern.size() - 3);
    if (!host.empty() && !host.starts_with('.') && !host.ends_with('.') &&
        host.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
                               "0123456789.-") == host.npos &&
        (!match_case || host == base::ToLowerASCII(host))) {
      whole_site = base::ToLowerASCII(host);
    }
  }
  size_t compared = 0;
  for (const auto& text : urls) {
    const GURL url(text);
    if (!url.is_valid()) continue;
    // A whole-site rule (||host^) has been matched by the request's host
    // since NCR-13, not by its expression: that host or under it, whatever
    // user name or port the URL carries.
    const bool expected = whole_site
        ? url.host() == *whole_site ||
              base::EndsWith(url.host(), "." + *whole_site)
        : RE2::PartialMatch(url.spec(), reference);
    const bool actual = engine->Evaluate({url, GURL("https://example.test/"),
                                          "script", "GET", true}).block;
    if (expected != actual) {
      std::cerr << "mismatch: rule " << pattern << (match_case ? " (match case)" : "")
                << " url " << url.spec() << " reference " << expected << "\n";
      CHECK(false);
    }
    ++compared;
  }
  return compared;
}
// The fixture's patterns and URLs, then seeded random ones over the
// characters that carry meaning in a pattern or a URL.
void CheckEquivalence(const std::vector<std::string>& patterns,
                      const std::vector<std::string>& urls) {
  size_t compared = 0;
  for (const auto& pattern : patterns) {
    for (const bool match_case : {false, true}) {
      compared += CheckEquivalent(pattern, match_case, urls);
    }
  }
  uint64_t state = 0x9e3779b97f4a7c15ull;
  const auto next = [&](size_t bound) {
    state = state * 6364136223846793005ull + 1442695040888963407ull;
    return static_cast<size_t>((state >> 33) % bound);
  };
  const auto pick = [&](std::string_view from, size_t length) {
    std::string out;
    for (size_t i = 0; i < length; ++i) out += from[next(from.size())];
    return out;
  };
  for (int round = 0; round < 400; ++round) {
    std::vector<std::string> random_urls;
    for (int i = 0; i < 40; ++i) {
      random_urls.push_back(
          std::string(next(4) ? "https://" : "http://") + pick("ab.-", 1 + next(3)) +
          ".test" + (next(4) ? "" : ":8080") + "/" + pick("abA/._-%^?=&*|", next(12)) +
          (next(5) ? "" : "#" + pick("ab.", 2)));
    }
    for (int i = 0; i < 25; ++i) {
      const std::array<std::string_view, 6> anchors = {"", "", "|", "||", "|http", "||a"};
      std::string pattern = std::string(anchors[next(anchors.size())]) + pick("abA.-/*^_%?=&", 1 + next(7)) +
                            (next(4) ? "" : "|");
      const char head = pattern.front();
      if (head == '!' || head == '[' || pattern.starts_with("@@") ||
          pattern.find('#') != pattern.npos || pattern.find('$') != pattern.npos) {
        continue;
      }
      compared += CheckEquivalent(pattern, next(5) == 0, random_urls);
    }
  }
  CHECK_GT(compared, 100000u);
  std::cout << "Matcher agrees with the compiled expressions on " << compared
            << " rule and URL pairs\n";
}
void CheckCompiledCache() {
  std::vector<aux_adblock::Source> sources = {
      {"test cache", R"RULES(||third-party.test^$script,third-party
||first-party.test^$script,~third-party
||ads.test/blocked^$document,important
@@||ads.test/blocked/allowed^$document,important
/banner[0-9]+[.]js$/
||rewrite.test^$removeparam=utm_source
||broken.test^$invalid-option
##.generic-first
example.test,sub.example.test##.matching-once
~sub.example.test##.everywhere-else
example.test,~sub.example.test##.parent-only
sub.example.test##.sub-only
other.test##.unrelated
example.test#@#.generic-first
example.test##article:has-text(Sponsor)
sub.example.test#@#article:has-text(Sponsor)
sub.example.test##article:has-text(Offer)
##.generic-last
)RULES"}};
  base::ScopedTempDir dir;
  CHECK(dir.CreateUniqueTempDir());
  const auto file = dir.GetPath().AppendASCII("compiled-filters");
  auto cold = aux_adblock::Engine::LoadOrCompile(sources, file, false);
  CHECK(!cold.cache_hit);
  CHECK(!cold.engine->is_memory_mapped());
  CHECK_EQ(cold.engine->rule_count(), 6u);
  const GURL document("https://sub.example.test/");
  const auto cosmetic = cold.engine->Cosmetics(document);
  CHECK(*cosmetic.FindList("selectors") ==
        base::ListValue().Append(".matching-once").Append(".sub-only").Append(
            ".generic-last"));
  CHECK(*cosmetic.FindList("procedural") ==
        base::ListValue().Append(base::DictValue()
                                    .Set("selector", "article")
                                    .Set("op", ":has-text(")
                                    .Set("value", "Offer")));
  const auto diagnostics = cold.engine->diagnostics().Clone();
  const auto decisions = [&](const aux_adblock::Engine& engine) {
    base::ListValue results;
    for (const auto* text :
         {"https://third-party.test/", "https://first-party.test/",
          "https://ads.test/blocked/", "https://ads.test/blocked/allowed/",
          "https://files.test/banner42.js",
          "https://rewrite.test/?utm_source=affiliate&keep=1"}) {
      for (bool third_party : {false, true}) {
        for (const auto* type : {"script", "document"}) {
          results.Append(engine.Evaluate({GURL(text), document, type, "GET",
                                          third_party}).ToValue());
        }
      }
    }
    return results;
  };
  const auto expected = decisions(*cold.engine);
  const auto size = cold.engine->SaveCache(cold.sources_key, file);
  CHECK_GT(size, 0u);
  cold.engine.reset();

  auto warm = aux_adblock::Engine::LoadOrCompile(sources, file, false);
  CHECK(warm.cache_hit);
  CHECK(warm.engine->is_memory_mapped());
  CHECK_EQ(warm.flatbuffer_size, size);
  CHECK(warm.engine->diagnostics() == diagnostics);
  CHECK(warm.engine->Cosmetics(document) == cosmetic);
  CHECK(decisions(*warm.engine) == expected);
  warm.engine.reset();

  sources[0].text += "||added.test^\n";
  auto refreshed = aux_adblock::Engine::LoadOrCompile(sources, file, false);
  CHECK(!refreshed.cache_hit);
  CHECK_EQ(refreshed.engine->rule_count(), 7u);
  CHECK_GT(refreshed.engine->SaveCache(refreshed.sources_key, file), 0u);
  refreshed.engine.reset();

  std::string bytes;
  CHECK(base::ReadFileToString(file, &bytes));
  bytes.front() ^= 1;
  CHECK(base::WriteFile(file, bytes));
  const auto recovered = aux_adblock::Engine::LoadOrCompile(sources, file, false);
  CHECK(!recovered.cache_hit);
  CHECK_EQ(recovered.engine->rule_count(), 7u);
}

void CheckGenericCosmeticTokenExtractionAndSplit() {
  const auto expect_tok = [](std::string_view sel, bool want_id,
                             std::string_view want_tok) {
    bool is_id = !want_id;
    std::string tok;
    CHECK(aux_adblock::ExtractGenericCosmeticToken(sel, &is_id, &tok)) << sel;
    CHECK_EQ(is_id, want_id) << sel;
    CHECK_EQ(tok, want_tok) << sel;
  };
  const auto expect_unindexed = [](std::string_view sel) {
    bool is_id = false;
    std::string tok;
    CHECK(!aux_adblock::ExtractGenericCosmeticToken(sel, &is_id, &tok)) << sel;
  };

  expect_tok("#AD_300", true, "AD_300");
  expect_tok(".ADBox", false, "ADBox");
  expect_tok("  .-advertsSidebar  ", false, "-advertsSidebar");
  expect_tok(".--custom-ad", false, "--custom-ad");
  expect_tok(".Ad.Leaderboard", false, "Leaderboard");
  expect_tok("#leaderboard.ad", true, "leaderboard");
  expect_tok("#adframe:not(frameset)", true, "adframe");
  expect_tok("#teaser1[style^=\"width:autopx;\"]", true, "teaser1");
  expect_tok(".ad-box:not(#ad-banner):not(:empty)", false, "ad-box");
  expect_tok(".foo[data-x=\"a > b\"]", false, "foo");
  expect_tok(".banner-img > .pbl", false, "pbl");
  expect_tok("div.a + span.b::after", false, "b");
  expect_tok(".a:has(> .b)", false, "a");

  expect_unindexed(".a, .b");
  expect_unindexed(":is(.a, .b)");
  expect_unindexed(":where(#a)");
  expect_unindexed(":has(.a)");
  expect_unindexed("div:nth-child(2n of .ad)");
  expect_unindexed("[class^=\"ad-\"]");
  expect_unindexed("AD-SLOT");
  expect_unindexed(".\\[\\&_\\.gdprAdTransparency\\]");
  expect_unindexed("#\\5f Cookie");
  expect_unindexed("#foo\\20 bar");
  expect_unindexed("div.ad||td");
  expect_unindexed("#123");
  expect_unindexed(".123");
  expect_unindexed(".-123");
  expect_unindexed("::slotted(.ad)");
  expect_unindexed(".ad::part(bar)");
  expect_unindexed("/*.a*/.b");
  expect_unindexed("@media screen");

  // Verify pre-subtraction of unconditional generic #@# exceptions, split
  // specific vs generic payloads, and flatbuffer cache parity.
  const std::vector<aux_adblock::Source> sources = {
      {"split", R"RULES(##.gen-class
###gen-id
##.gen-global-exc
#@#.gen-global-exc
example.test##.gen-global-exc
##[data-unindexed="1"]
##.gen-host-exc
example.test#@#.gen-host-exc
~sub.example.test##.cond-generic
example.test##.host-specific
)RULES"}};
  base::ScopedTempDir dir;
  CHECK(dir.CreateUniqueTempDir());
  const auto file = dir.GetPath().AppendASCII("split-filters");
  const auto verify_engine = [](const aux_adblock::Engine& engine) {
    const auto& generic = engine.generic_cosmetic_data();
    // 4 positive unconditional generic rules after pre-subtracting .gen-global-exc.
    CHECK_EQ(generic.total_count, 4u);
    CHECK_EQ(generic.indexed_rules.size(), 3u);
    CHECK_EQ(generic.unindexed_rules.size(), 1u);
    CHECK_EQ(generic.unindexed_rules[0].selector, "[data-unindexed=\"1\"]");
    CHECK_EQ(generic.unindexed_css,
             "[data-unindexed=\"1\"]{display:none!important}\n");

    aux_adblock::Engine::SplitCosmetics clean;
    engine.CosmeticsSplit(GURL("https://clean.test/"), true, &clean);
    CHECK_EQ(clean.specific_css, ".cond-generic{display:none!important}\n");
    CHECK_EQ(clean.max_generic_count, 4u);
    CHECK(clean.generic_exceptions.empty());

    aux_adblock::Engine::SplitCosmetics example;
    engine.CosmeticsSplit(GURL("https://example.test/"), true, &example);
    // example.test##.gen-global-exc must still be suppressed by global #@#.
    CHECK_EQ(example.specific_css,
             ".cond-generic{display:none!important}\n"
             ".host-specific{display:none!important}\n");
    CHECK_EQ(example.max_generic_count, 4u);
    CHECK_EQ(example.generic_exceptions.size(), 1u);
    CHECK_EQ(example.generic_exceptions[0], ".gen-host-exc");

    aux_adblock::Engine::SplitCosmetics sub;
    engine.CosmeticsSplit(GURL("https://sub.example.test/"), true, &sub);
    CHECK_EQ(sub.specific_css, ".host-specific{display:none!important}\n");
    CHECK_EQ(sub.generic_exceptions.size(), 1u);
    CHECK_EQ(sub.generic_exceptions[0], ".gen-host-exc");

    // include_generic == false must match Engine::Cosmetics(doc, false):
    // unconditional generic #@# exceptions are ignored when generics are off.
    aux_adblock::Engine::SplitCosmetics specific_only;
    engine.CosmeticsSplit(GURL("https://example.test/"), false,
                          &specific_only);
    CHECK_EQ(specific_only.specific_css,
             ".gen-global-exc{display:none!important}\n"
             ".host-specific{display:none!important}\n");
    CHECK_EQ(specific_only.max_generic_count, 0u);
    CHECK(specific_only.generic_exceptions.empty());
  };

  auto cold = aux_adblock::Engine::LoadOrCompile(sources, file, false);
  CHECK(!cold.cache_hit);
  CHECK(!cold.engine->is_memory_mapped());
  verify_engine(*cold.engine);
  CHECK_GT(cold.engine->SaveCache(cold.sources_key, file), 0u);
  cold.engine.reset();

  auto warm = aux_adblock::Engine::LoadOrCompile(sources, file, false);
  CHECK(warm.cache_hit);
  CHECK(warm.engine->is_memory_mapped());
  verify_engine(*warm.engine);
}

void CheckEnginesEqual(const aux_adblock::Engine& cold,
                       const aux_adblock::Engine& warm,
                       const std::vector<aux_adblock::Request>& requests,
                       const std::vector<GURL>& docs) {
  CHECK_EQ(cold.rule_count(), warm.rule_count());
  CHECK_EQ(cold.cosmetic_count(), warm.cosmetic_count());
  CHECK_EQ(cold.generic_cosmetic_count(), warm.generic_cosmetic_count());
  CHECK_EQ(cold.compiled_bytes(), warm.compiled_bytes());
  CHECK_EQ(cold.regex_count(), warm.regex_count());
  CHECK(cold.diagnostics() == warm.diagnostics());

  const auto cold_gen = cold.generic_cosmetic_data();
  const auto warm_gen = warm.generic_cosmetic_data();
  CHECK_EQ(cold_gen.total_count, warm_gen.total_count);
  CHECK_EQ(cold_gen.total_count, cold.generic_cosmetic_count());
  CHECK_EQ(cold_gen.unindexed_css, warm_gen.unindexed_css);
  CHECK_EQ(cold_gen.indexed_rules.size(), warm_gen.indexed_rules.size());
  for (size_t i = 0; i < cold_gen.indexed_rules.size(); ++i) {
    CHECK_EQ(cold_gen.indexed_rules[i].index, warm_gen.indexed_rules[i].index);
    CHECK_EQ(cold_gen.indexed_rules[i].is_id, warm_gen.indexed_rules[i].is_id);
    CHECK_EQ(cold_gen.indexed_rules[i].token, warm_gen.indexed_rules[i].token);
    CHECK_EQ(cold_gen.indexed_rules[i].selector,
             warm_gen.indexed_rules[i].selector);
  }
  CHECK_EQ(cold_gen.unindexed_rules.size(), warm_gen.unindexed_rules.size());
  for (size_t i = 0; i < cold_gen.unindexed_rules.size(); ++i) {
    CHECK_EQ(cold_gen.unindexed_rules[i].index,
             warm_gen.unindexed_rules[i].index);
    CHECK_EQ(cold_gen.unindexed_rules[i].selector,
             warm_gen.unindexed_rules[i].selector);
  }

  for (const auto& req : requests) {
    const auto a = cold.Evaluate(req).ToValue();
    const auto b = warm.Evaluate(req).ToValue();
    CHECK(a == b) << "Evaluate mismatch for " << req.url.spec() << " type="
                  << req.type << " method=" << req.method
                  << " third_party=" << req.third_party;
  }
  CHECK(cold.RegexDiagnostics() == warm.RegexDiagnostics());

  for (const auto& doc : docs) {
    for (bool include_generic : {false, true}) {
      CHECK(cold.Cosmetics(doc, include_generic) ==
            warm.Cosmetics(doc, include_generic))
          << "Cosmetics mismatch for " << doc.spec();

      std::string cold_css, warm_css;
      base::ListValue cold_proc, warm_proc;
      cold.CosmeticsCss(doc, include_generic, &cold_css, &cold_proc);
      warm.CosmeticsCss(doc, include_generic, &warm_css, &warm_proc);
      CHECK_EQ(cold_css, warm_css)
          << "CosmeticsCss mismatch for " << doc.spec();
      CHECK(cold_proc == warm_proc)
          << "CosmeticsCss procedural mismatch for " << doc.spec();

      aux_adblock::Engine::SplitCosmetics cold_split, warm_split;
      cold.CosmeticsSplit(doc, include_generic, &cold_split);
      warm.CosmeticsSplit(doc, include_generic, &warm_split);
      CHECK_EQ(cold_split.specific_css, warm_split.specific_css)
          << "CosmeticsSplit specific_css mismatch for " << doc.spec();
      CHECK_EQ(cold_split.max_generic_count, warm_split.max_generic_count);
      CHECK(cold_split.generic_exceptions == warm_split.generic_exceptions);
      CHECK(cold_split.procedural == warm_split.procedural);
    }
  }
}

void AppendSha256Trailer(std::string* bytes) {
  const auto digest = crypto::hash::Sha256(base::as_byte_span(*bytes));
  bytes->append(base::as_string_view(digest));
}

// Rewrites CompiledFilters.version (field 0, VT_VERSION = 4) in a valid
// FlatBuffer payload and updates its trailing SHA-256 digest.
std::string PatchFlatbufferVersion(std::string bytes, uint32_t new_version) {
  CHECK_GT(bytes.size(), crypto::hash::kSha256Size + 16u);
  bytes.resize(bytes.size() - crypto::hash::kSha256Size);
  auto span = base::as_writable_byte_span(bytes);
  uint32_t root_offset = 0;
  base::byte_span_from_ref(root_offset)
      .copy_from(span.subspan(0u, sizeof(root_offset)));
  CHECK_LT(static_cast<size_t>(root_offset) + 4u, span.size());
  int32_t vtable_soffset = 0;
  base::byte_span_from_ref(vtable_soffset)
      .copy_from(span.subspan(root_offset, sizeof(vtable_soffset)));
  const size_t vtable_pos =
      static_cast<size_t>(static_cast<int64_t>(root_offset) - vtable_soffset);
  CHECK_LT(vtable_pos + 6u, span.size());
  uint16_t version_field_off = 0;
  base::byte_span_from_ref(version_field_off)
      .copy_from(span.subspan(vtable_pos + 4u, sizeof(version_field_off)));
  CHECK_GT(version_field_off, 0u);
  const size_t version_pos =
      static_cast<size_t>(root_offset) + version_field_off;
  CHECK_LE(version_pos + sizeof(new_version), span.size());
  span.subspan(version_pos, sizeof(new_version))
      .copy_from(base::byte_span_from_ref(new_version));
  AppendSha256Trailer(&bytes);
  return bytes;
}

void CheckZeroCopyMmapDifferentialParity() {
  const std::vector<aux_adblock::Source> sources = {
      {"core-network", R"RULES(! Comment line
[Adblock Plus 2.0]
||ads.test^$script,third-party
@@||ads.test/allowed^$script
||ads.test/allowed/critical^$script,important
@@||ads.test/allowed/critical/override^$script,important
ads-rank-check
||rank.test/ads-rank-check
ads-rank-important$important
||rank.test/ads-rank-important$important
||post-only.test^$method=post
||get-only.test^$method=get
||scoped.test^$domain=allow.test|~sub.allow.test
||noimg.test^$~image
||onlyimg.test^$image
||CaseHost.test^$match-case
|https://case.test/Exact|$match-case
/banner[0-9]+\.js$/
/TRACKER_[A-Z]+/$match-case
/bad[regex/
||redir-js.test^$script,redirect=noopjs
||redir-txt.test^$redirect=nooptext
||redir-gif.test^$image,redirect=1x1.gif
||strip.test^$removeparam=utm_source
||strip2.test^$removeparam=fbclid
/tracker/pixel.$image
&adid=
adsbygoogle*
||wholesite.test^
||pathsite.test/ads/
||landing.test/offer$document
/sponsored-content/
@@||wholesite.test/allowed/
||unknown.test^$unimplemented-option
)RULES"},
      {"cosmetics", R"RULES(##.gen-class
###gen-id
##.parent > .child-tok
##[data-ad="1"]
##.a, .b
##::slotted(.ad)
##.gen-suppressed
#@#.gen-suppressed
#@#.gen-suppressed
example.test##.gen-suppressed
##div.promo:has-text(Ad)
##div.keep-proc:has-text(Keep)
#@#div.keep-proc:has-text(Keep)
sub.example.test#@#div.promo:has-text(Ad)
~sub.example.test##.cond-gen
~clean.test##.not-on-clean
example.test,sub.example.test##.both
example.test,~sub.example.test##.parent-only
sub.example.test##.sub-only
example.test#@#.gen-class
example.test##article:matches-attr(data-ad=1)
example.test##section:matches-css(color: red)
##.broken(paren
example.test##div+js(nope)
)RULES"}};

  std::vector<aux_adblock::Request> requests;
  const auto add_req = [&](const char* url, const char* init, const char* type,
                           const char* method, bool third) {
    requests.push_back({GURL(url), GURL(init), type, method, third});
  };
  for (const char* url : {
           "https://ads.test/a.js",
           "https://ads.test/allowed/a.js",
           "https://ads.test/allowed/critical/a.js",
           "https://ads.test/allowed/critical/override/a.js",
           "https://rank.test/ads-rank-check",
           "https://rank.test/ads-rank-important",
           "https://post-only.test/api",
           "https://get-only.test/api",
           "https://scoped.test/p.js",
           "https://noimg.test/x",
           "https://onlyimg.test/x",
           "https://casehost.test/x",
           "https://case.test/Exact",
           "https://case.test/exact",
           "https://files.test/banner42.js",
           "https://files.test/TRACKER_XYZ",
           "https://files.test/tracker_xyz",
           "https://redir-js.test/a.js",
           "https://redir-txt.test/a.txt",
           "https://redir-gif.test/a.gif",
           "https://strip.test/path?a=1&utm_source=x&b=2",
           "https://strip2.test/path?fbclid=abc&keep=1",
           "https://cdn.test/Tracker/Pixel.gif",
           "https://cdn.test/mytracker/pixel.gif",
           "https://x.test/i.png?a=1&adid=7&adid=8",
           "https://x.test/adsbygoogle.js",
           "https://wholesite.test/",
           "https://sub.wholesite.test/any/page",
           "https://wholesite.test/allowed/page",
           "https://pathsite.test/ads/",
           "https://pathsite.test/ads/a.js",
           "https://landing.test/offer",
           "https://news.test/sponsored-content/story",
           "https://clean.test/static/app.js",
       }) {
    for (const char* init : {"https://example.test/", "https://allow.test/",
                             "https://sub.allow.test/"}) {
      for (const char* type : {"script", "image", "document", "subdocument"}) {
        for (const char* method : {"GET", "POST"}) {
          for (bool third : {false, true}) {
            add_req(url, init, type, method, third);
          }
        }
      }
    }
  }
  const std::vector<GURL> docs = {
      GURL(),
      GURL("https://clean.test/"),
      GURL("https://example.test/"),
      GURL("https://sub.example.test/"),
      GURL("https://deep.sub.example.test/"),
      GURL("https://other.test/"),
  };

  base::ScopedTempDir dir;
  CHECK(dir.CreateUniqueTempDir());
  const auto cache_file = dir.GetPath().AppendASCII("compiled-filters.fb");

  // 1. Cold compile vs mmap-restored differential parity.
  auto cold_build =
      aux_adblock::Engine::LoadOrCompile(sources, cache_file, false);
  CHECK(!cold_build.cache_hit);
  CHECK(!cold_build.engine->is_memory_mapped());
  // /banner[0-9]+\.js$/, /TRACKER_[A-Z]+/, and /sponsored-content/.
  CHECK_EQ(cold_build.engine->regex_count(), 3u);
  CHECK_GT(cold_build.engine->compiled_bytes(), 0u);
  const size_t saved_size =
      cold_build.engine->SaveCache(cold_build.sources_key, cache_file);
  CHECK_GT(saved_size, 0u);

  // Release cold engine from Shared() before testing warm mmap load, keeping a
  // separate fresh cold Engine::Compile() reference for side-by-side checks.
  cold_build.engine.reset();
  auto warm_build =
      aux_adblock::Engine::LoadOrCompile(sources, cache_file, false);
  CHECK(warm_build.cache_hit);
  CHECK(warm_build.engine->is_memory_mapped());
  CHECK_EQ(warm_build.flatbuffer_size, saved_size);

  const auto cold_ref = aux_adblock::Engine::Compile(sources);
  CHECK(!cold_ref->is_memory_mapped());
  CheckEnginesEqual(*cold_ref, *warm_build.engine, requests, docs);

  // 2. Equivalence patterns differential parity (cold vs mmap).
  {
    const std::vector<aux_adblock::Source> eq_sources = {
        {"eq", R"RULES(||ads.test^
@@||ads.test/allowed^
||ads.test/allowed/critical^
||rewrite.test^
||noop.test^
/tracker/pixel.
&adid=
adsbygoogle*
||wholesite.test^
||pathsite.test/ads/
||landing.test/offer
/sponsored-content/
||wholesite.test/allowed/
|https://ads.test/
a.js|
||test^
^a.js^
*ads*
||ads.TEST^$match-case
|https://*.test/*.js|
ads.test/a.js^|
/ad^
)RULES"}};
    const auto eq_file = dir.GetPath().AppendASCII("eq-filters.fb");
    auto eq_cold = aux_adblock::Engine::LoadOrCompile(eq_sources, eq_file, false);
    CHECK(!eq_cold.cache_hit);
    CHECK_GT(eq_cold.engine->SaveCache(eq_cold.sources_key, eq_file), 0u);
    eq_cold.engine.reset();
    auto eq_warm = aux_adblock::Engine::LoadOrCompile(eq_sources, eq_file, false);
    CHECK(eq_warm.cache_hit);
    CHECK(eq_warm.engine->is_memory_mapped());
    const auto eq_ref = aux_adblock::Engine::Compile(eq_sources);
    std::vector<aux_adblock::Request> eq_reqs;
    for (const char* u : {
             "https://ads.test/a.js",
             "https://cdn.test/Tracker/Pixel.gif",
             "https://cdn.test/mytracker/pixel.gif",
             "https://x.test/i.png?a=1&adid=7",
             "https://x.test/adsbygoogle.js",
             "https://ads.test/allowed/a.js",
             "https://ads.test/allowed/critical/a.js",
             "https://wholesite.test/",
             "https://sub.wholesite.test/any/page",
             "https://wholesite.test/allowed/page",
             "https://pathsite.test/ads/a.js",
             "https://user@ads.test:8443/a.js?b#c",
             "http://notads.test/",
             "https://ads.test.evil/",
             "https://evil.test/?u=https://ads.test/a.js",
             "https://a.b.ads.test/AD",
         }) {
      eq_reqs.push_back(
          {GURL(u), GURL("https://example.test/"), "script", "GET", true});
    }
    CheckEnginesEqual(*eq_ref, *eq_warm.engine, eq_reqs, docs);
  }

  // 3. 8-thread concurrent evaluation & cosmetic reads on mmap-backed engine.
  {
    std::vector<base::DictValue> baseline_eval;
    baseline_eval.reserve(requests.size());
    for (const auto& req : requests) {
      baseline_eval.push_back(cold_ref->Evaluate(req).ToValue());
    }
    std::vector<std::string> baseline_css(docs.size());
    std::vector<base::ListValue> baseline_proc(docs.size());
    for (size_t i = 0; i < docs.size(); ++i) {
      cold_ref->CosmeticsCss(docs[i], true, &baseline_css[i], &baseline_proc[i]);
    }
    std::vector<std::thread> workers;
    workers.reserve(8);
    for (int t = 0; t < 8; ++t) {
      workers.emplace_back([&, t]() {
        for (int iter = 0; iter < 500; ++iter) {
          const size_t ridx =
              static_cast<size_t>(iter * 7 + t) % requests.size();
          CHECK(warm_build.engine->Evaluate(requests[ridx]).ToValue() ==
                baseline_eval[ridx]);
          if (iter % 25 == 0) {
            const size_t didx = static_cast<size_t>(iter + t) % docs.size();
            std::string css;
            base::ListValue proc;
            warm_build.engine->CosmeticsCss(docs[didx], true, &css, &proc);
            CHECK_EQ(css, baseline_css[didx]);
            CHECK(proc == baseline_proc[didx]);
            aux_adblock::Engine::SplitCosmetics split;
            warm_build.engine->CosmeticsSplit(docs[didx], true, &split);
            CHECK_EQ(split.max_generic_count <=
                         warm_build.engine->generic_cosmetic_count(),
                     true);
          }
        }
      });
    }
    for (auto& worker : workers) {
      worker.join();
    }
    // Verify usage counts stayed consistent and readable after concurrent load.
    CHECK_EQ(warm_build.engine->RegexDiagnostics().size(),
             std::min<size_t>(warm_build.engine->rule_count(), 256u));
  }

  // 4. Empty sources round-trip (cold + mmap).
  {
    const std::vector<aux_adblock::Source> empty_sources;
    const auto empty_file = dir.GetPath().AppendASCII("empty-filters.fb");
    auto empty_cold =
        aux_adblock::Engine::LoadOrCompile(empty_sources, empty_file, false);
    CHECK(!empty_cold.cache_hit);
    CHECK_EQ(empty_cold.engine->rule_count(), 0u);
    CHECK_EQ(empty_cold.engine->cosmetic_count(), 0u);
    CHECK_EQ(empty_cold.engine->generic_cosmetic_count(), 0u);
    CHECK_GT(empty_cold.engine->SaveCache(empty_cold.sources_key, empty_file),
             0u);
    empty_cold.engine.reset();
    auto empty_warm =
        aux_adblock::Engine::LoadOrCompile(empty_sources, empty_file, false);
    CHECK(empty_warm.cache_hit);
    CHECK(empty_warm.engine->is_memory_mapped());
    const auto empty_ref = aux_adblock::Engine::Compile(empty_sources);
    CheckEnginesEqual(*empty_ref, *empty_warm.engine, requests, docs);
  }

  // 5. Corrupt, truncated, wrong-version, invalid-FlatBuffer, oversized, and
  // symlinked cache recovery tests.
  std::string valid_cache_bytes;
  CHECK(base::ReadFileToString(cache_file, &valid_cache_bytes));
  warm_build.engine.reset();

  // 5a. Truncated cache files (0, 16, 32, and half bytes).
  for (size_t trunc : {size_t{0}, size_t{16}, crypto::hash::kSha256Size,
                       valid_cache_bytes.size() / 2}) {
    const auto f = dir.GetPath().AppendASCII("trunc.fb");
    CHECK(base::WriteFile(f, std::string_view(valid_cache_bytes).substr(0, trunc)));
    auto res = aux_adblock::Engine::LoadOrCompile(sources, f, false);
    CHECK(!res.cache_hit);
    CHECK(!res.engine->is_memory_mapped());
    CHECK_EQ(res.engine->rule_count(), cold_ref->rule_count());
  }

  // 5b. Valid SHA-256 over wrong version (v1 and v99).
  for (uint32_t bad_ver : {1u, 99u}) {
    const auto f = dir.GetPath().AppendASCII("wrong-version.fb");
    CHECK(base::WriteFile(f, PatchFlatbufferVersion(valid_cache_bytes, bad_ver)));
    auto res = aux_adblock::Engine::LoadOrCompile(sources, f, false);
    CHECK(!res.cache_hit);
    CHECK(!res.engine->is_memory_mapped());
    CHECK_EQ(res.engine->rule_count(), cold_ref->rule_count());
  }

  // 5c. Valid SHA-256 over invalid FlatBuffer body (rejected by Verifier).
  {
    const auto f = dir.GetPath().AppendASCII("bad-fb.fb");
    std::string garbage(128, '\x5a');
    AppendSha256Trailer(&garbage);
    CHECK(base::WriteFile(f, garbage));
    auto res = aux_adblock::Engine::LoadOrCompile(sources, f, false);
    CHECK(!res.cache_hit);
    CHECK(!res.engine->is_memory_mapped());
  }

  // 5d. Oversized file (> 64 MiB sparse file).
  {
    const auto f = dir.GetPath().AppendASCII("oversized.fb");
    base::File oversized(f, base::File::FLAG_CREATE_ALWAYS |
                                base::File::FLAG_WRITE);
    CHECK(oversized.IsValid());
    CHECK(oversized.SetLength(64 * 1024 * 1024 + 4096));
    oversized.Close();
    auto res = aux_adblock::Engine::LoadOrCompile(sources, f, false);
    CHECK(!res.cache_hit);
    CHECK(!res.engine->is_memory_mapped());
  }

#if BUILDFLAG(IS_POSIX)
  // 5e. Symlinked cache file and symlinked parent directory must be refused.
  {
    const auto link_file = dir.GetPath().AppendASCII("symlink-cache.fb");
    CHECK_EQ(symlink(cache_file.value().c_str(), link_file.value().c_str()), 0);
    auto res = aux_adblock::Engine::LoadOrCompile(sources, link_file, false);
    CHECK(!res.cache_hit);
    CHECK(!res.engine->is_memory_mapped());
    CHECK_EQ(res.engine->SaveCache(res.sources_key, link_file), 0u);

    const auto real_sub = dir.GetPath().AppendASCII("real-sub");
    CHECK(base::CreateDirectory(real_sub));
    CHECK(base::WriteFile(real_sub.AppendASCII("compiled-filters.fb"),
                          valid_cache_bytes));
    const auto link_dir = dir.GetPath().AppendASCII("link-sub");
    CHECK_EQ(symlink(real_sub.value().c_str(), link_dir.value().c_str()), 0);
    const auto via_link_dir = link_dir.AppendASCII("compiled-filters.fb");
    auto res2 =
        aux_adblock::Engine::LoadOrCompile(sources, via_link_dir, false);
    CHECK(!res2.cache_hit);
    CHECK(!res2.engine->is_memory_mapped());
    CHECK_EQ(res2.engine->SaveCache(res2.sources_key, via_link_dir), 0u);
  }
#endif

  // 5f. Atomic rewrite recovers cache cleanly for subsequent warm mmap load.
  {
    const auto f = dir.GetPath().AppendASCII("recover.fb");
    CHECK(base::WriteFile(f, "corrupt"));
    auto rebuilt = aux_adblock::Engine::LoadOrCompile(sources, f, false);
    CHECK(!rebuilt.cache_hit);
    CHECK_GT(rebuilt.engine->SaveCache(rebuilt.sources_key, f), 0u);
    rebuilt.engine.reset();
    auto warm = aux_adblock::Engine::LoadOrCompile(sources, f, false);
    CHECK(warm.cache_hit);
    CHECK(warm.engine->is_memory_mapped());
    const auto fresh_cold = aux_adblock::Engine::Compile(sources);
    CheckEnginesEqual(*fresh_cold, *warm.engine, requests, docs);
  }

  std::cout << "Zero-copy mmap differential parity, recovery, and 8-thread "
               "concurrent checks passed\n";
}

// With list files as arguments: compiles them as one engine's sources and
// prints what the limits did, for sizing them against real lists.
int Measure(base::span<char*> files) {
  std::vector<aux_adblock::Source> sources;
  for (const char* file : files) {
    std::string text;
    if (!base::ReadFileToString(base::FilePath(file), &text)) {
      std::cerr << "cannot read " << file << "\n";
      return 1;
    }
    sources.push_back({file, std::move(text)});
  }
  base::ScopedTempDir dir;
  CHECK(dir.CreateUniqueTempDir());
  const auto file = dir.GetPath().AppendASCII("compiled-filters");
  const auto cold_start = base::TimeTicks::Now();
  auto cold = aux_adblock::Engine::LoadOrCompile(sources, file, false);
  const auto cold_time = base::TimeTicks::Now() - cold_start;
  CHECK(!cold.cache_hit);
  const auto cache_start = base::TimeTicks::Now();
  const size_t cache_size = cold.engine->SaveCache(cold.sources_key, file);
  const auto cache_time = base::TimeTicks::Now() - cache_start;
  cold.engine.reset();
  const auto warm_start = base::TimeTicks::Now();
  const auto warm = aux_adblock::Engine::LoadOrCompile(sources, file, false);
  const auto warm_time = base::TimeTicks::Now() - warm_start;
  CHECK(warm.cache_hit);
  const auto& engine = warm.engine;
  std::cout << "network rules " << engine->rule_count() << ", cosmetic rules "
            << engine->cosmetic_count() << ", estimated bytes "
            << engine->compiled_bytes() << ", cold ms "
            << cold_time.InMilliseconds() << ", warm ms "
            << warm_time.InMilliseconds() << ", cache write ms "
            << cache_time.InMilliseconds() << ", cache bytes " << cache_size
            << "\n";
  for (const auto& row : engine->diagnostics()) {
    const auto& source = row.GetDict();
    std::cout << *source.FindString("id") << ": network "
              << source.FindInt("networkRuleCount").value_or(0) << ", cosmetic "
              << source.FindInt("cosmeticRuleCount").value_or(0) << ", parse errors "
              << source.FindInt("parseErrorCount").value_or(0) << ", over the limit "
              << source.FindInt("overLimitCount").value_or(0) << "\n";
  }
  return 0;
}
int main(int argc, char** argv) {
  // SAFETY: argv holds argc entries.
  const auto arguments = UNSAFE_BUFFERS(base::span(argv, static_cast<size_t>(argc)));
  if (argc > 1) return Measure(arguments.subspan(1u));
  CheckCompiledCache();
  CheckGenericCosmeticTokenExtractionAndSplit();
  CheckZeroCopyMmapDifferentialParity();
  auto engine = aux_adblock::Engine::Compile(
      {{"fixture", R"RULES(||ads.test^$script,third-party
@@||ads.test/allowed^$script
||ads.test/allowed/critical^$script,important
||rewrite.test^$removeparam=utm_source
||noop.test^$script,redirect=noopjs
example.test##.advert
example.test##.keep
example.test#@#.keep
example.test##article:has-text(Sponsor)
||unknown.test^$unimplemented-option
/banner\.js$/
/tracker/pixel.$image
&adid=
adsbygoogle*
||wholesite.test^
||pathsite.test/ads/
||landing.test/offer$document
/sponsored-content/
@@||wholesite.test/allowed/
)RULES"}});
  auto request = [](const char* url, const char* type = "script",
                    bool third = true) {
    return aux_adblock::Request{GURL(url), GURL("https://example.test/"), type,
                                "GET", third};
  };
  CHECK(engine->Evaluate(request("https://ads.test/a.js")).block);
  // Token-indexed rules (NC-10) match whole tokens, in any case.
  CHECK(engine->Evaluate(request("https://cdn.test/Tracker/Pixel.gif", "image")).block);
  CHECK(!engine->Evaluate(request("https://cdn.test/mytracker/pixel.gif", "image")).block);
  CHECK(engine->Evaluate(request("https://x.test/i.png?a=1&adid=7", "image")).block);
  // An unbounded literal is checked for every request.
  CHECK(engine->Evaluate(request("https://x.test/adsbygoogle.js")).block);
  CHECK(!engine->Evaluate(request("https://ads.test/a.js", "image")).block);
  CHECK(!engine->Evaluate(request("https://ads.test/a.js", "script", false))
             .block);
  auto exception = engine->Evaluate(request("https://ads.test/allowed/a.js"));
  CHECK(exception.has_exception);
  CHECK(!exception.block);
  auto important =
      engine->Evaluate(request("https://ads.test/allowed/critical/a.js"));
  CHECK(important.important);
  CHECK(important.block);
  CHECK_EQ(
      engine
          ->Evaluate(request("https://rewrite.test/path?a=1&utm_source=x&b=2"))
          .rewritten_url,
      "https://rewrite.test/path?a=1&b=2");
  CHECK_EQ(engine->Evaluate(request("https://noop.test/a.js")).redirect,
           "noopjs");
  CHECK(engine->Evaluate(request("https://files.test/banner.js")).block);
  // A regular expression ends at its closing slash, whatever its options hold.
  // Read as one expression, this rule's to=com|de|in blocked every address with
  // "de" in it (uBlock filters, 2026-12-22).
  const auto expressions = aux_adblock::Engine::Compile(
      {{"expressions", R"RULES(/^https:\/\/[0-9a-z]{6,12}\.(?:com|de|in)(?:\/[a-z]{2,10}){1,3}$/$script,xhr,3p,match-case,from=~edu|~gov,to=com|de|in,ipaddress=/^64\.120\.116\.15[34]$/
/\/spot\.js$/$script,third-party
/\/plain-\d+\.gif$/
/path-to.js$script,to=com|de|in,ipaddress=/^64\.120\.116\.15[34]$/
/path-header.js$script,domain=a.com|de|b.com,header=server:/^x/
/path-domain.js$script,domain=/^foo|de/
/query?$filter=ads$image
/\/price\$usd=\d+/
)RULES"}});
  CHECK(!expressions->Evaluate(request("https://wiki.test/w/load.php?codex", "stylesheet", false)).block);
  CHECK(!expressions->Evaluate(request("https://cdn.test/index.js")).block);
  CHECK(expressions->Evaluate(request("https://cdn.test/spot.js")).block);
  CHECK(!expressions->Evaluate(request("https://cdn.test/spot.js", "image")).block);
  CHECK(expressions->Evaluate(request("https://cdn.test/plain-12.gif", "image")).block);
  CHECK(expressions->Evaluate(request("https://cdn.test/query?$filter=ads", "image")).block);
  CHECK(!expressions->Evaluate(request("https://cdn.test/query?$filter=ads")).block);
  CHECK(expressions->Evaluate(request("https://cdn.test/price$usd=12", "image")).block);
  // D-14: a page the person opens is blocked only by a rule that names
  // `document` or is a whole site. The same rules still block what pages load.
  const auto page = [&](const char* url) { return request(url, "document", false); };
  CHECK(engine->Evaluate(page("https://wholesite.test/")).block);
  CHECK(engine->Evaluate(page("https://sub.wholesite.test/any/page")).block);
  CHECK(!engine->Evaluate(page("https://wholesite.test/allowed/page")).block);
  CHECK(engine->Evaluate(page("https://landing.test/offer")).block);
  CHECK(!engine->Evaluate(page("https://pathsite.test/ads/")).block);
  CHECK(engine->Evaluate(request("https://pathsite.test/ads/a.js")).block);
  CHECK(!engine->Evaluate(page("https://news.test/sponsored-content/story")).block);
  CHECK(engine->Evaluate(request("https://news.test/sponsored-content/a.png", "image")).block);
  CHECK(!engine->Evaluate(page("https://x.test/page?a=1&adid=7")).block);
  CHECK(!engine->Evaluate(page("https://x.test/adsbygoogle")).block);
  CHECK(engine->Evaluate(request("https://x.test/frame?a=1&adid=7", "subdocument")).block);
  // Every ordinary pattern matches as the expression it used to compile to.
  CheckEquivalence(
      {"||ads.test^", "@@||ads.test/allowed^", "||ads.test/allowed/critical^",
       "||rewrite.test^", "||noop.test^", "/tracker/pixel.", "&adid=",
       "adsbygoogle*", "||wholesite.test^", "||pathsite.test/ads/",
       "||landing.test/offer", "/sponsored-content/", "||wholesite.test/allowed/",
       "|https://ads.test/", "a.js|", "||test^", "^a.js^", "*ads*", "||ads.TEST^",
       "|https://*.test/*.js|", "ads.test/a.js^|", "/ad^", "^", "||"},
      {"https://ads.test/a.js", "https://cdn.test/Tracker/Pixel.gif",
       "https://cdn.test/mytracker/pixel.gif", "https://x.test/i.png?a=1&adid=7",
       "https://x.test/adsbygoogle.js", "https://ads.test/allowed/a.js",
       "https://ads.test/allowed/critical/a.js",
       "https://rewrite.test/path?a=1&utm_source=x&b=2", "https://noop.test/a.js",
       "https://files.test/banner.js", "https://wholesite.test/",
       "https://sub.wholesite.test/any/page", "https://wholesite.test/allowed/page",
       "https://landing.test/offer", "https://pathsite.test/ads/",
       "https://pathsite.test/ads/a.js", "https://news.test/sponsored-content/story",
       "https://news.test/sponsored-content/a.png", "https://x.test/page?a=1&adid=7",
       "https://x.test/adsbygoogle", "https://x.test/frame?a=1&adid=7",
       "https://user@ads.test:8443/a.js?b#c", "http://notads.test/", "https://ads.test.evil/",
       "https://evil.test/?u=https://ads.test/a.js", "https://a.b.ads.test/AD"});
  // Rules past a limit are reported as that, and the same sources share one engine.
  CHECK_EQ(engine->diagnostics()[0].GetDict().FindInt("overLimitCount").value_or(-1), 0);
  const std::vector<aux_adblock::Source> shared = {{"a", "||shared.test^\n"}};
  const auto first = aux_adblock::Engine::CompileShared(shared, false);
  CHECK_EQ(first.get(), aux_adblock::Engine::CompileShared(shared, false).get());
  CHECK_NE(first.get(),
           aux_adblock::Engine::CompileShared({{"a", "||other.test^\n"}}, false).get());
  // Clearing the engine cache rebuilds, and the rebuilt engine is then the one shared.
  const auto rebuilt = aux_adblock::Engine::CompileShared(shared, true);
  CHECK_NE(first.get(), rebuilt.get());
  CHECK_EQ(rebuilt.get(), aux_adblock::Engine::CompileShared(shared, false).get());
  auto cosmetics = engine->Cosmetics(GURL("https://example.test/"));
  CHECK_EQ(cosmetics.FindList("selectors")->size(), 1u);
  CHECK_EQ(cosmetics.FindList("procedural")->size(), 1u);
  CHECK(engine->Cosmetics(GURL("https://other.test/"))
            .FindList("selectors")
            ->empty());
  CHECK_EQ(engine->diagnostics()[0]
               .GetDict()
               .FindInt("parseErrorCount")
               .value_or(-1),
           1);
  CHECK(aux_adblock::ValidSubscriptionURL(
      GURL("https://filters.example.org/list.txt")));
  for (const auto* url :
       {"http://filters.example.org/list", "https://127.0.0.1/list",
        "https://[::1]/list", "https://10.0.0.1/list",
        "https://example.local/list", "https://x.localhost/list",
        "https://user:password@example.org/list",
        "https://example.org/list#fragment"}) {
    CHECK(!aux_adblock::ValidSubscriptionURL(GURL(url)));
  }
  // Verify concurrent evaluation across 8 worker threads matches single-thread
  // decisions identically (covering sharded ProxyFactory execution).
  {
    const std::vector<aux_adblock::Request> batch = {
        request("https://ads.test/a.js"),
        request("https://cdn.test/Tracker/Pixel.gif", "image"),
        request("https://cdn.test/tracker/tracker/pixel.gif", "image"),
        request("https://x.test/i.png?a=1&adid=7&adid=8", "image"),
        request("https://x.test/adsbygoogle.js"),
        request("https://ads.test/allowed/a.js"),
        request("https://ads.test/allowed/critical/a.js"),
        request("https://rewrite.test/path?a=1&utm_source=x&b=2"),
        request("https://noop.test/a.js"),
        request("https://files.test/banner.js"),
        request("https://clean.test/static/app.js", "script", false),
        request("https://clean.test/Static/App.JS", "script", false),
    };
    std::vector<base::DictValue> baseline;
    baseline.reserve(batch.size());
    for (const auto& req : batch) {
      baseline.push_back(engine->Evaluate(req).ToValue());
    }
    std::vector<std::thread> workers;
    workers.reserve(8);
    for (int t = 0; t < 8; ++t) {
      workers.emplace_back([&, t]() {
        for (int iter = 0; iter < 500; ++iter) {
          const size_t idx = static_cast<size_t>(iter + t) % batch.size();
          CHECK(engine->Evaluate(batch[idx]).ToValue() == baseline[idx]);
        }
      });
    }
    for (auto& worker : workers) worker.join();
  }
  std::cout << "Native engine "
               "block/exception/important/type/party/rewrite/redirect/regex/"
               "cosmetic/procedural/concurrent/URL checks passed\n";
}
