// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_clean_link.h"

#include <algorithm>
#include <array>
#include <iterator>
#include <span>
#include <string>
#include <string_view>
#include <vector>

#include "base/strings/escape.h"
#include "base/strings/string_split.h"
#include "base/strings/string_util.h"

namespace aux {
namespace {

using namespace std::string_view_literals;

// Global query parameter prefixes documented for campaign attribution or
// outbound link tracking (Urchin/Google Analytics, HubSpot Ads, Matomo,
// Meta outbound share context tokens).
constexpr auto kGlobalPrefixes = std::to_array({
    "__cft__"sv,
    "__xts__"sv,
    "hsa_"sv,
    "mtm_"sv,
    "utm_"sv,
});

// Global exact query parameter names documented by ad networks, analytics
// vendors, email service providers, affiliate networks, and social platforms
// as pure attribution/tracking tokens rather than page-identifying state.
constexpr auto kGlobalExactParams = std::to_array({
    "__hsfp"sv,
    "__hssc"sv,
    "__hstc"sv,
    "__s"sv,
    "__tn__"sv,
    "_bhlid"sv,
    "_branch_match_id"sv,
    "_branch_referrer"sv,
    "_bta_c"sv,
    "_bta_tid"sv,
    "_ga"sv,
    "_gl"sv,
    "_hsenc"sv,
    "_hsmi"sv,
    "_ke"sv,
    "_kx"sv,
    "_openstat"sv,
    "action_object_map"sv,
    "action_ref_map"sv,
    "action_type_map"sv,
    "cjdata"sv,
    "cjevent"sv,
    "ck_subscriber_id"sv,
    "dclid"sv,
    "dicbo"sv,
    "dm_i"sv,
    "ef_id"sv,
    "elqtrack"sv,
    "elqtrackid"sv,
    "epik"sv,
    "fb_action_ids"sv,
    "fb_action_types"sv,
    "fb_ref"sv,
    "fb_source"sv,
    "fbclid"sv,
    "ga_campaign"sv,
    "ga_content"sv,
    "ga_medium"sv,
    "ga_source"sv,
    "ga_term"sv,
    "gad_campaignid"sv,
    "gad_source"sv,
    "gbraid"sv,
    "gclid"sv,
    "gclsrc"sv,
    "guccounter"sv,
    "guce_referrer"sv,
    "guce_referrer_sig"sv,
    "hmb_campaign"sv,
    "hmb_medium"sv,
    "hmb_source"sv,
    "hsctatracking"sv,
    "igsh"sv,
    "igshid"sv,
    "irclickid"sv,
    "irgwc"sv,
    "li_fat_id"sv,
    "mc_cid"sv,
    "mc_eid"sv,
    "mkt_tok"sv,
    "mkwid"sv,
    "ml_subscriber"sv,
    "ml_subscriber_hash"sv,
    "msclkid"sv,
    "ns_campaign"sv,
    "ns_fee"sv,
    "ns_linkname"sv,
    "ns_mchannel"sv,
    "ns_source"sv,
    "oft_c"sv,
    "oft_ck"sv,
    "oft_d"sv,
    "oft_id"sv,
    "oft_ids"sv,
    "oft_k"sv,
    "oft_lk"sv,
    "oft_sk"sv,
    "oly_anon_id"sv,
    "oly_enc_id"sv,
    "pcrid"sv,
    "piwik_campaign"sv,
    "piwik_keyword"sv,
    "piwik_kwd"sv,
    "pk_campaign"sv,
    "pk_cid"sv,
    "pk_content"sv,
    "pk_keyword"sv,
    "pk_kwd"sv,
    "pk_medium"sv,
    "pk_source"sv,
    "qclid"sv,
    "raneaid"sv,
    "ranmid"sv,
    "ransiteid"sv,
    "rb_clickid"sv,
    "rdt_cid"sv,
    "ref_src"sv,
    "s_cid"sv,
    "s_kwcid"sv,
    "sc_cid"sv,
    "sms_click"sv,
    "sms_source"sv,
    "sms_uph"sv,
    "srsltid"sv,
    "ss_campaign_id"sv,
    "ss_campaign_name"sv,
    "ss_campaign_sent_date"sv,
    "ss_email_id"sv,
    "sscid"sv,
    "tblci"sv,
    "trk_contact"sv,
    "trk_module"sv,
    "trk_msg"sv,
    "trk_sid"sv,
    "ttclid"sv,
    "twclid"sv,
    "vero_conv"sv,
    "vero_id"sv,
    "vgo_ee"sv,
    "wbraid"sv,
    "wickedid"sv,
    "wt_mc"sv,
    "wt_zmc"sv,
    "xtor"sv,
    "yclid"sv,
    "ysclid"sv,
    "zanpid"sv,
});

// Parameters whose presence indicates a paid ad click (rather than organic
// social sharing such as plain fbclid), enabling ad-template parameter cleanup.
constexpr auto kAdClickSignalParams = std::to_array({
    "dclid"sv,
    "ef_id"sv,
    "epik"sv,
    "gad_campaignid"sv,
    "gad_source"sv,
    "gbraid"sv,
    "gclid"sv,
    "gclsrc"sv,
    "li_fat_id"sv,
    "msclkid"sv,
    "qclid"sv,
    "rdt_cid"sv,
    "s_kwcid"sv,
    "sc_cid"sv,
    "ttclid"sv,
    "twclid"sv,
    "wbraid"sv,
    "yclid"sv,
});

// Paid utm_medium values that mark an ad click.
constexpr auto kPaidMediumValues = std::to_array({
    "ad"sv,
    "ads"sv,
    "cpc"sv,
    "cpm"sv,
    "cpv"sv,
    "display"sv,
    "paid"sv,
    "paid-search"sv,
    "paid-social"sv,
    "paid_search"sv,
    "paid_social"sv,
    "paidsearch"sv,
    "paidsocial"sv,
    "ppc"sv,
    "sem"sv,
});

// Ad platform template parameters (Google Ads ValueTrack / Microsoft Ads /
// Meta) removed only when the URL carries an ad-click signal.
constexpr auto kAdTemplateExactParams = std::to_array({
    "ad_group_id"sv,
    "adgroup_id"sv,
    "adgroupid"sv,
    "adposition"sv,
    "adset_id"sv,
    "campaignid"sv,
    "creative_id"sv,
    "creativeid"sv,
    "extensionid"sv,
    "feeditemid"sv,
    "loc_interest_ms"sv,
    "loc_physical_ms"sv,
    "targetid"sv,
});

// ValueTrack / Microsoft Ads network codes for the `network` template param.
constexpr auto kAdNetworkCodes = std::to_array({
    "a"sv,
    "d"sv,
    "g"sv,
    "o"sv,
    "s"sv,
    "vp"sv,
    "x"sv,
    "ytv"sv,
});

// Site-scoped tracking parameters removed only on their matching domain.
constexpr auto kAliExpressParams = std::to_array({
    "aff_fcid"sv,
    "aff_fsk"sv,
    "aff_platform"sv,
    "aff_trace_key"sv,
    "algo_exp_id"sv,
    "algo_pvid"sv,
    "gatewayadapt"sv,
    "pdp_ext_f"sv,
    "pdp_npi"sv,
    "scm"sv,
    "sk"sv,
    "spm"sv,
});

constexpr auto kAmazonParams = std::to_array({
    "_encoding"sv,
    "ascsubtag"sv,
    "camp"sv,
    "content-id"sv,
    "creative"sv,
    "creativeasin"sv,
    "crid"sv,
    "dchild"sv,
    "dib"sv,
    "dib_tag"sv,
    "linkcode"sv,
    "linkid"sv,
    "qid"sv,
    "ref"sv,
    "ref_"sv,
    "social_share"sv,
    "sprefix"sv,
    "sr"sv,
    "tag"sv,
});

constexpr auto kAppleAppsParams = std::to_array({
    "ct"sv,
    "itscg"sv,
    "itsct"sv,
    "pt"sv,
});

constexpr auto kBingSearchParams = std::to_array({
    "cvid"sv,
    "form"sv,
    "ghacc"sv,
    "ghc"sv,
    "ghpl"sv,
    "ghsh"sv,
    "lq"sv,
    "pq"sv,
    "qs"sv,
    "sc"sv,
    "sk"sv,
    "sp"sv,
});

constexpr auto kEbayParams = std::to_array({
    "_trkparms"sv,
    "_trksid"sv,
    "amdata"sv,
    "campid"sv,
    "customid"sv,
    "mkcid"sv,
    "mkevt"sv,
    "mkrid"sv,
    "toolid"sv,
});

constexpr auto kFacebookParams = std::to_array({
    "comment_tracking"sv,
    "eav"sv,
    "eid"sv,
    "fref"sv,
    "hc_location"sv,
    "hc_ref"sv,
    "mibextid"sv,
    "paipv"sv,
    "rdid"sv,
    "ref"sv,
    "refid"sv,
    "sfnsn"sv,
});

constexpr auto kGoogleSearchParams = std::to_array({
    "aqs"sv,
    "bih"sv,
    "biw"sv,
    "client"sv,
    "cshid"sv,
    "dpr"sv,
    "ei"sv,
    "fbs"sv,
    "gs_l"sv,
    "gs_lcp"sv,
    "gs_lcrp"sv,
    "gs_lp"sv,
    "gs_ssp"sv,
    "ictx"sv,
    "ie"sv,
    "iflsig"sv,
    "oe"sv,
    "oq"sv,
    "prmd"sv,
    "rlz"sv,
    "sa"sv,
    "sca_esv"sv,
    "sca_upv"sv,
    "sclient"sv,
    "sei"sv,
    "source"sv,
    "sourceid"sv,
    "stick"sv,
    "sxsrf"sv,
    "uact"sv,
    "ved"sv,
});

constexpr auto kLinkedInParams = std::to_array({
    "ebp"sv,
    "lici"sv,
    "lipi"sv,
    "midsig"sv,
    "midtoken"sv,
    "rcm"sv,
    "refid"sv,
    "trackingid"sv,
    "trk"sv,
    "trkinfo"sv,
});

constexpr auto kMediumParams = std::to_array({
    "source"sv,
});

constexpr auto kMsnParams = std::to_array({
    "cvid"sv,
    "ocid"sv,
});

constexpr auto kNyTimesParams = std::to_array({
    "referringsource"sv,
    "smid"sv,
    "smtyp"sv,
});

constexpr auto kPinterestParams = std::to_array({
    "invite_code"sv,
    "sender"sv,
    "sfo"sv,
});

constexpr auto kQuoraParams = std::to_array({
    "ch"sv,
    "oid"sv,
    "share"sv,
    "srid"sv,
    "target_type"sv,
});

constexpr auto kRedditParams = std::to_array({
    "$3p"sv,
    "$deep_link"sv,
    "correlation_id"sv,
    "rdt"sv,
    "ref"sv,
    "ref_campaign"sv,
    "ref_source"sv,
    "share_id"sv,
});

constexpr auto kSpotifyParams = std::to_array({
    "dlsi"sv,
    "nd"sv,
    "si"sv,
});

constexpr auto kSubstackParams = std::to_array({
    "r"sv,
    "triedredirect"sv,
});

constexpr auto kThreadsParams = std::to_array({
    "slof"sv,
    "xmt"sv,
});

constexpr auto kTikTokParams = std::to_array({
    "_d"sv,
    "_r"sv,
    "_t"sv,
    "checksum"sv,
    "embed_source"sv,
    "enter_from"sv,
    "enter_method"sv,
    "is_copy_url"sv,
    "is_from_webapp"sv,
    "refer"sv,
    "sec_user_id"sv,
    "sender_device"sv,
    "sender_web_id"sv,
    "share_app_id"sv,
    "share_author_id"sv,
    "share_item_id"sv,
    "share_link_id"sv,
    "share_region"sv,
    "social_share_type"sv,
    "timestamp"sv,
    "tt_from"sv,
    "u_code"sv,
    "user_id"sv,
    "web_id"sv,
});

constexpr auto kTwitchParams = std::to_array({
    "tt_content"sv,
    "tt_medium"sv,
});

constexpr auto kTwitterParams = std::to_array({
    "s"sv,
    "t"sv,
});

constexpr auto kYouTubeParams = std::to_array({
    "embeds_referring_euri"sv,
    "embeds_referring_origin"sv,
    "feature"sv,
    "pp"sv,
    "si"sv,
    "source_ve_path"sv,
});

static_assert(std::ranges::is_sorted(kGlobalPrefixes));
static_assert(std::ranges::is_sorted(kGlobalExactParams));
static_assert(std::ranges::is_sorted(kAdClickSignalParams));
static_assert(std::ranges::is_sorted(kPaidMediumValues));
static_assert(std::ranges::is_sorted(kAdTemplateExactParams));
static_assert(std::ranges::is_sorted(kAdNetworkCodes));
static_assert(std::ranges::is_sorted(kAliExpressParams));
static_assert(std::ranges::is_sorted(kAmazonParams));
static_assert(std::ranges::is_sorted(kAppleAppsParams));
static_assert(std::ranges::is_sorted(kBingSearchParams));
static_assert(std::ranges::is_sorted(kEbayParams));
static_assert(std::ranges::is_sorted(kFacebookParams));
static_assert(std::ranges::is_sorted(kGoogleSearchParams));
static_assert(std::ranges::is_sorted(kLinkedInParams));
static_assert(std::ranges::is_sorted(kMediumParams));
static_assert(std::ranges::is_sorted(kMsnParams));
static_assert(std::ranges::is_sorted(kNyTimesParams));
static_assert(std::ranges::is_sorted(kPinterestParams));
static_assert(std::ranges::is_sorted(kQuoraParams));
static_assert(std::ranges::is_sorted(kRedditParams));
static_assert(std::ranges::is_sorted(kSpotifyParams));
static_assert(std::ranges::is_sorted(kSubstackParams));
static_assert(std::ranges::is_sorted(kThreadsParams));
static_assert(std::ranges::is_sorted(kTikTokParams));
static_assert(std::ranges::is_sorted(kTwitchParams));
static_assert(std::ranges::is_sorted(kTwitterParams));
static_assert(std::ranges::is_sorted(kYouTubeParams));

bool ContainsSorted(const auto& table, std::string_view key) {
  return std::ranges::binary_search(table, key);
}

std::string DecodeAsciiLower(std::string_view input) {
  constexpr base::UnescapeRule::Type kComponentUnescape =
      base::UnescapeRule::SPACES | base::UnescapeRule::PATH_SEPARATORS |
      base::UnescapeRule::URL_SPECIAL_CHARS_EXCEPT_PATH_SEPARATORS |
      base::UnescapeRule::REPLACE_PLUS_WITH_SPACE;
  return base::ToLowerASCII(
      base::UnescapeURLComponent(input, kComponentUnescape));
}

std::string_view SplitKey(std::string_view segment) {
  return segment.substr(0, segment.find('='));
}

std::string_view SplitValue(std::string_view segment) {
  const size_t eq = segment.find('=');
  return eq == std::string_view::npos ? std::string_view()
                                      : segment.substr(eq + 1);
}

enum class SiteKind {
  kAliExpress,
  kAmazon,
  kAppleApps,
  kBingSearch,
  kEbay,
  kFacebook,
  kGoogleSearch,
  kLinkedIn,
  kMedium,
  kMsn,
  kNyTimes,
  kPinterest,
  kQuora,
  kReddit,
  kSpotify,
  kSubstack,
  kThreads,
  kTikTok,
  kTwitch,
  kTwitter,
  kYouTube,
};

// Where a site's own share and tracking parameters apply.
struct Site {
  // A registrable domain, matching it and its subdomains; or, with
  // `any_country`, a brand matching it under any country domain
  // (google.com, google.co.uk, google.com.au, google.de).
  std::string_view domain;
  bool any_country;
  // Only addresses whose path starts with this, when set.
  std::string_view path;
  SiteKind kind;
  // With `any_country`, when set: the only labels allowed before the brand
  // ("" for none), so the brand's other services keep their parameters.
  std::span<const std::string_view> hosts = {};
};

// The retail store only: not aws.amazon.com, developer.amazon.com and the
// brand's other services, whose `tag` or `ref` may mean something.
constexpr std::string_view kAmazonStoreHosts[] = {"", "www", "smile"};

constexpr Site kSites[] = {
    {"youtube.com", false, {}, SiteKind::kYouTube},
    {"youtu.be", false, {}, SiteKind::kYouTube},
    {"youtube-nocookie.com", false, {}, SiteKind::kYouTube},
    {"spotify.com", false, {}, SiteKind::kSpotify},
    {"spotify.link", false, {}, SiteKind::kSpotify},
    {"x.com", false, {}, SiteKind::kTwitter},
    {"twitter.com", false, {}, SiteKind::kTwitter},
    {"facebook.com", false, {}, SiteKind::kFacebook},
    {"threads.net", false, {}, SiteKind::kThreads},
    {"threads.com", false, {}, SiteKind::kThreads},
    {"tiktok.com", false, {}, SiteKind::kTikTok},
    {"linkedin.com", false, {}, SiteKind::kLinkedIn},
    {"reddit.com", false, {}, SiteKind::kReddit},
    {"pinterest", true, {}, SiteKind::kPinterest},
    {"amazon", true, {}, SiteKind::kAmazon, kAmazonStoreHosts},
    {"google", true, "/search", SiteKind::kGoogleSearch},
    {"bing.com", false, "/search", SiteKind::kBingSearch},
    {"medium.com", false, {}, SiteKind::kMedium},
    {"substack.com", false, {}, SiteKind::kSubstack},
    {"twitch.tv", false, {}, SiteKind::kTwitch},
    {"msn.com", false, {}, SiteKind::kMsn},
    {"ebay", true, {}, SiteKind::kEbay},
    {"aliexpress.com", false, {}, SiteKind::kAliExpress},
    {"aliexpress.us", false, {}, SiteKind::kAliExpress},
    {"quora.com", false, {}, SiteKind::kQuora},
    {"apps.apple.com", false, {}, SiteKind::kAppleApps},
    {"nytimes.com", false, {}, SiteKind::kNyTimes},
};

// com, de, fr ... or co.uk, com.au, co.jp ...
bool IsCountryDomain(std::span<const std::string_view> labels) {
  auto is_code = [](std::string_view label) {
    return label.size() == 2 || label == "com";
  };
  if (labels.size() == 1) {
    return is_code(labels[0]);
  }
  return labels.size() == 2 && (labels[0] == "co" || labels[0] == "com") &&
         labels[1].size() == 2;
}

// The host exactly as written, so a host ending in a root dot matches no
// site.
bool HostMatches(std::string_view host, const Site& site) {
  if (!site.any_country) {
    return host == site.domain ||
           (host.size() > site.domain.size() && host.ends_with(site.domain) &&
            host[host.size() - site.domain.size() - 1] == '.');
  }
  // The first label naming the brand must be followed by a country domain.
  const std::vector<std::string_view> labels = base::SplitStringPiece(
      host, ".", base::KEEP_WHITESPACE, base::SPLIT_WANT_ALL);
  const auto brand = std::ranges::find(labels, site.domain);
  if (brand == labels.end() ||
      !IsCountryDomain(std::span(std::next(brand), labels.end()))) {
    return false;
  }
  if (site.hosts.empty()) {
    return true;
  }
  const auto before = std::distance(labels.begin(), brand);
  const std::string_view prefix =
      before == 1 ? labels[0] : std::string_view();
  return before <= 1 && std::ranges::contains(site.hosts, prefix);
}

bool IsGlobalTrackingParam(std::string_view key) {
  for (std::string_view prefix : kGlobalPrefixes) {
    if (key.starts_with(prefix)) {
      return true;
    }
  }
  return ContainsSorted(kGlobalExactParams, key);
}

bool IsAdClickSignal(std::string_view key, std::string_view raw_value) {
  if (key.starts_with("hsa_") || ContainsSorted(kAdClickSignalParams, key)) {
    return true;
  }
  if (key == "utm_medium") {
    return ContainsSorted(kPaidMediumValues, DecodeAsciiLower(raw_value));
  }
  return false;
}

bool IsPlacementDomainValue(std::string_view value) {
  if (value.empty()) {
    return true;
  }
  if (value.find('.') == std::string_view::npos) {
    return false;
  }
  return std::ranges::all_of(value, [](char c) {
    return base::IsAsciiLower(c) || base::IsAsciiDigit(c) || c == '.' ||
           c == '-';
  });
}

bool IsAdTemplateParam(std::string_view key, std::string_view raw_value) {
  if (ContainsSorted(kAdTemplateExactParams, key)) {
    return true;
  }
  const std::string value = DecodeAsciiLower(raw_value);
  if (key == "device") {
    return value == "c" || value == "m" || value == "t";
  }
  if (key == "matchtype" || key == "match_type") {
    return value == "e" || value == "p" || value == "b";
  }
  if (key == "network") {
    return ContainsSorted(kAdNetworkCodes, value);
  }
  if (key == "placement") {
    return IsPlacementDomainValue(value);
  }
  if (key == "creative") {
    // Strip numeric ad-creative IDs (9+ ASCII digits) while leaving short
    // non-ad page values like `creative=7` intact.
    return value.size() >= 9 &&
           std::ranges::all_of(value,
                               [](char c) { return base::IsAsciiDigit(c); });
  }
  return false;
}

bool IsSiteTrackingParam(SiteKind site, std::string_view key) {
  switch (site) {
    case SiteKind::kAliExpress:
      return ContainsSorted(kAliExpressParams, key);
    case SiteKind::kAmazon:
      return key.starts_with("pd_rd_") || key.starts_with("pf_rd_") ||
             ContainsSorted(kAmazonParams, key);
    case SiteKind::kAppleApps:
      return ContainsSorted(kAppleAppsParams, key);
    case SiteKind::kBingSearch:
      return ContainsSorted(kBingSearchParams, key);
    case SiteKind::kEbay:
      return ContainsSorted(kEbayParams, key);
    case SiteKind::kFacebook:
      return ContainsSorted(kFacebookParams, key);
    case SiteKind::kGoogleSearch:
      return ContainsSorted(kGoogleSearchParams, key);
    case SiteKind::kLinkedIn:
      return ContainsSorted(kLinkedInParams, key);
    case SiteKind::kMedium:
      return ContainsSorted(kMediumParams, key);
    case SiteKind::kMsn:
      return ContainsSorted(kMsnParams, key);
    case SiteKind::kNyTimes:
      return ContainsSorted(kNyTimesParams, key);
    case SiteKind::kPinterest:
      return ContainsSorted(kPinterestParams, key);
    case SiteKind::kQuora:
      return ContainsSorted(kQuoraParams, key);
    case SiteKind::kReddit:
      return ContainsSorted(kRedditParams, key);
    case SiteKind::kSpotify:
      return ContainsSorted(kSpotifyParams, key);
    case SiteKind::kSubstack:
      return ContainsSorted(kSubstackParams, key);
    case SiteKind::kThreads:
      return ContainsSorted(kThreadsParams, key);
    case SiteKind::kTikTok:
      return ContainsSorted(kTikTokParams, key);
    case SiteKind::kTwitch:
      return ContainsSorted(kTwitchParams, key);
    case SiteKind::kTwitter:
      return ContainsSorted(kTwitterParams, key);
    case SiteKind::kYouTube:
      return ContainsSorted(kYouTubeParams, key);
  }
}

}  // namespace

GURL CleanLink(const GURL& url) {
  if (!url.is_valid() || !url.SchemeIsHTTPOrHTTPS() || !url.has_query()) {
    return url;
  }

  const std::vector<std::string_view> segments = base::SplitStringPiece(
      url.query(), "&", base::KEEP_WHITESPACE, base::SPLIT_WANT_ALL);

  bool has_ad_click = false;
  for (std::string_view segment : segments) {
    if (segment.empty()) {
      continue;
    }
    if (IsAdClickSignal(DecodeAsciiLower(SplitKey(segment)),
                        SplitValue(segment))) {
      has_ad_click = true;
      break;
    }
  }

  // Every site the address belongs to adds its own parameters.
  std::vector<SiteKind> sites;
  const std::string_view host = url.host();
  const std::string_view path = url.path();
  for (const Site& site : kSites) {
    if (HostMatches(host, site) && path.starts_with(site.path)) {
      sites.push_back(site.kind);
    }
  }
  bool removed_any = false;
  std::string rebuilt_query;
  for (std::string_view segment : segments) {
    if (segment.empty()) {
      continue;
    }
    const std::string key = DecodeAsciiLower(SplitKey(segment));
    if (IsGlobalTrackingParam(key) ||
        std::ranges::any_of(sites,
                            [&](SiteKind site) {
                              return IsSiteTrackingParam(site, key);
                            }) ||
        (has_ad_click && IsAdTemplateParam(key, SplitValue(segment)))) {
      removed_any = true;
      continue;
    }
    if (!rebuilt_query.empty()) {
      rebuilt_query.push_back('&');
    }
    rebuilt_query.append(segment);
  }

  if (!removed_any) {
    return url;
  }

  GURL::Replacements replacements;
  if (rebuilt_query.empty()) {
    replacements.ClearQuery();
  } else {
    replacements.SetQueryStr(rebuilt_query);
  }
  return url.ReplaceComponents(replacements);
}

}  // namespace aux
