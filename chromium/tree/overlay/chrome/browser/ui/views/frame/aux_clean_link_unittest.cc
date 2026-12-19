// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_clean_link.h"

#include <string>

#include "testing/gtest/include/gtest/gtest.h"
#include "url/gurl.h"

namespace aux {
namespace {

std::string Clean(const char* spec) {
  return CleanLink(GURL(spec)).spec();
}

TEST(AuxCleanLinkTest, RemovesCampaignTagsKeepingTheRestInOrder) {
  EXPECT_EQ("https://example.com/a?id=7&page=2#top",
            Clean("https://example.com/a?utm_source=news&id=7&utm_medium=email"
                  "&page=2&fbclid=IwAR0#top"));
}

TEST(AuxCleanLinkTest, DropsTheQuestionMarkWhenNothingIsLeft) {
  EXPECT_EQ("https://example.com/post",
            Clean("https://example.com/post?utm_campaign=x&gclid=1"));
}

TEST(AuxCleanLinkTest, LeavesAnAddressWithNothingToRemoveUnchanged) {
  for (const char* spec :
       {"https://example.com/a?b=%20c&&d", "https://github.com/o/r?ref=main",
        "https://example.com/", "https://example.com/?q=utm_source"}) {
    EXPECT_EQ(GURL(spec).spec(), Clean(spec)) << spec;
  }
}

TEST(AuxCleanLinkTest, KeepsTheSpellingOfKeptParameters) {
  EXPECT_EQ("https://example.com/?q=a%20b+c&x=%2F",
            Clean("https://example.com/?q=a%20b+c&utm_term=t&x=%2F"));
}

TEST(AuxCleanLinkTest, MatchesNamesWithoutRegardToCaseOrEscaping) {
  EXPECT_EQ("https://example.com/?a=1",
            Clean("https://example.com/?UTM_Source=x&a=1&utm%5Fmedium=y"
                  "&MSCLKID=z"));
}

TEST(AuxCleanLinkTest, NeverTouchesOtherSchemes) {
  for (const char* spec : {"ftp://example.com/?utm_source=x",
                           "chrome://settings/?utm_source=x",
                           "file:///tmp/a.html?utm_source=x"}) {
    EXPECT_EQ(GURL(spec).spec(), Clean(spec)) << spec;
  }
}

TEST(AuxCleanLinkTest, YouTubeKeepsItsTimeAndPlaylist) {
  EXPECT_EQ("https://www.youtube.com/watch?v=abc&t=42&list=PL1",
            Clean("https://www.youtube.com/watch?v=abc&si=Xy_1&t=42"
                  "&feature=shared&list=PL1&pp=ygU"));
  EXPECT_EQ("https://youtu.be/abc?t=10",
            Clean("https://youtu.be/abc?si=Q2w&t=10"));
}

TEST(AuxCleanLinkTest, SiteParametersApplyOnlyOnTheirSite) {
  EXPECT_EQ("https://open.spotify.com/track/1",
            Clean("https://open.spotify.com/track/1?si=abc"));
  EXPECT_EQ("https://example.com/?si=abc&t=5&s=20&tag=v2",
            Clean("https://example.com/?si=abc&t=5&s=20&tag=v2"));
  EXPECT_EQ("https://x.com/user/status/1",
            Clean("https://x.com/user/status/1?s=20&t=AbC&ref_src=twsrc"));
}

TEST(AuxCleanLinkTest, AmazonByCountryWithPrefixedNames) {
  EXPECT_EQ("https://www.amazon.co.uk/dp/B0?th=1&psc=1",
            Clean("https://www.amazon.co.uk/dp/B0?pd_rd_w=1&th=1&pf_rd_p=2"
                  "&tag=aff-21&psc=1&qid=3"));
  EXPECT_EQ("https://www.amazon.de/dp/B0", Clean("https://www.amazon.de/dp/B0?ref_=x"));
  // Not a country domain of the brand.
  EXPECT_EQ("https://amazon.example.com/?tag=a",
            Clean("https://amazon.example.com/?tag=a"));
  EXPECT_EQ("https://www.amazon.com.evil.io/?tag=a",
            Clean("https://www.amazon.com.evil.io/?tag=a"));
  EXPECT_EQ("https://amazon.com/dp/B0", Clean("https://amazon.com/dp/B0?tag=a"));
}

TEST(AuxCleanLinkTest, AmazonRulesStayInTheStore) {
  for (const char* spec :
       {"https://aws.amazon.com/ec2/?ref=console&tag=x",
        "https://developer.amazon.com/docs?ref_=nav&sr=1",
        "https://music.amazon.co.uk/albums/B0?ref=dm_sh_1&tag=y",
        "https://a.b.amazon.com/?tag=z"}) {
    EXPECT_EQ(GURL(spec).spec(), Clean(spec)) << spec;
  }
}

TEST(AuxCleanLinkTest, KeepsRefUrlWhichCanBeAReturnAddress) {
  EXPECT_EQ("https://example.com/login?ref_url=%2Faccount",
            Clean("https://example.com/login?ref_url=%2Faccount&ref_src=twsrc"));
}

TEST(AuxCleanLinkTest, GoogleSearchOnlyNotItsRedirects) {
  EXPECT_EQ("https://www.google.com/search?q=aux&hl=en",
            Clean("https://www.google.com/search?q=aux&sca_esv=1&hl=en"
                  "&ei=abc&ved=0ah&oq=au&gs_lp=Egx"));
  EXPECT_EQ("https://www.google.co.jp/search?q=a",
            Clean("https://www.google.co.jp/search?q=a&sourceid=chrome&ie=UTF-8"));
  const char* redirect =
      "https://www.google.com/url?sa=t&source=web&url=https://a.test/&ved=1"
      "&usg=AOv";
  EXPECT_EQ(GURL(redirect).spec(), Clean(redirect));
}

TEST(AuxCleanLinkTest, SubdomainsMatchButLookalikesDoNot) {
  EXPECT_EQ("https://m.facebook.com/story.php?id=1",
            Clean("https://m.facebook.com/story.php?id=1&mibextid=Zb"));
  EXPECT_EQ("https://notfacebook.com/?mibextid=Zb",
            Clean("https://notfacebook.com/?mibextid=Zb"));
}

TEST(AuxCleanLinkTest, AnAdClickComesBackAsThePage) {
  const char* expected = "https://shop.example.test/catalog";
  EXPECT_EQ(expected,
            Clean("https://shop.example.test/catalog?gclid=test-click"
                  "&utm_source=example&utm_medium=cpc&utm_campaign=sample"
                  "&utm_term=blue%20mug&utm_content=101&hsa_acc=100"
                  "&hsa_cam=102&hsa_grp=103&hsa_ad=104&hsa_src=g&hsa_tgt=kwd-1"
                  "&hsa_kw=blue%20mug&hsa_mt=b&hsa_net=adwords&hsa_ver=3"
                  "&gad_source=1&gad_campaignid=105&gbraid=test-braid"));
  EXPECT_EQ(expected,
            Clean("https://shop.example.test/catalog?utm_source=example"
                  "&utm_medium=cpc&utm_campaign=sample&adgroup_id=106"
                  "&matchtype=b&device=c&network=g&placement=&creative=123456789"
                  "&gclid=test-click"));
}

TEST(AuxCleanLinkTest, AnAdClickKeepsTheShopsSearch) {
  EXPECT_EQ("https://shopee.sg/search?keyword=shoes",
            Clean("https://shopee.sg/search?keyword=shoes&gclid=X"));
  EXPECT_EQ("https://shop.example/p?color=red&keyword=shoes#reviews",
            Clean("https://shop.example/p?campaignid=9&color=red&device=m"
                  "&keyword=shoes&network=g&placement=&creative=652345678901"
                  "&msclkid=abc#reviews"));
}

TEST(AuxCleanLinkTest, AnAdClickKeepsCommonWordsWithTheirOwnValues) {
  // The same names as an ad template's, holding what the page means by them.
  EXPECT_EQ("https://example.com/s?device=iphone-15&network=wifi"
            "&placement=sidebar&creative=7&kw=shoes&target=%2Fcart"
            "&campaign=spring&ad_id=1234567890",
            Clean("https://example.com/s?device=iphone-15&network=wifi"
                  "&placement=sidebar&creative=7&kw=shoes&target=%2Fcart"
                  "&campaign=spring&ad_id=1234567890&gclid=X&matchtype=b"));
}

TEST(AuxCleanLinkTest, AdCreativeKeepsShortNumericValues) {
  EXPECT_EQ("https://example.test/page?creative=123",
            Clean("https://example.test/page?gclid=X&creative=123"));
  EXPECT_EQ("https://example.test/page?creative=01234567",
            Clean("https://example.test/page?gclid=X&creative=01234567"));
  EXPECT_EQ("https://example.test/page",
            Clean("https://example.test/page?gclid=X&creative=012345678"));
}

TEST(AuxCleanLinkTest, PaidMediumMarksAnAdClick) {
  EXPECT_EQ("https://example.com/?ad_id=5&campaign_id=6",
            Clean("https://example.com/?utm_medium=Paid_Social&adset_id=4"
                  "&ad_id=5&campaign_id=6"));
  EXPECT_EQ("https://example.com/",
            Clean("https://example.com/?utm_medium=cpc&adgroupid=4"));
}

TEST(AuxCleanLinkTest, AdTemplateNamesStayWithoutAnAdClick) {
  // Google Ads' own pages, a dashboard and a shop: the same names mean
  // something here.
  for (const char* spec :
       {"https://ads.google.com/aw/adgroups?campaignId=1&adGroupId=2",
        "https://example.com/report?campaign_id=6&device=ios",
        "https://example.com/search?keyword=shoes&network=wifi"}) {
    EXPECT_EQ(GURL(spec).spec(), Clean(spec)) << spec;
  }
  // An organic campaign tag isn't an ad click either.
  EXPECT_EQ("https://example.com/search?keyword=shoes",
            Clean("https://example.com/search?keyword=shoes"
                  "&utm_medium=email&utm_source=news"));
}

TEST(AuxCleanLinkTest, MarketingPlatformIdentifiers) {
  EXPECT_EQ("https://example.com/post?id=3",
            Clean("https://example.com/post?_hsenc=p2A&_hsmi=9&id=3"
                  "&mc_cid=1&mc_eid=2&ss_email_id=7&ck_subscriber_id=8"
                  "&_bhlid=x&xtor=RSS-1&ef_id=z:G:s&qclid=q&irgwc=1"));
}

TEST(AuxCleanLinkTest, PinterestShareLink) {
  EXPECT_EQ("https://www.pinterest.co.uk/pin/123/",
            Clean("https://www.pinterest.co.uk/pin/123/?invite_code=ab"
                  "&sender=cd&sfo=1"));
}

}  // namespace
}  // namespace aux
