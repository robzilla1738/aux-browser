
export type FilterList = {id: string; title: string; url: string; /** A regional list's language, as a BCP 47 code. */ language?: string};

// Only these defaults ship in the worker. Settings also uses the full catalogue below.
const easyList = {id: 'easylist', title: 'EasyList', url: 'https://easylist.to/easylist/easylist.txt'};
const ublockAds = {id: 'ublock-ads', title: 'uBlock filters – Ads', url: 'https://ublockorigin.github.io/uAssets/filters/filters.min.txt'};
const ublockUnbreak = {id: 'ublock-unbreak', title: 'uBlock filters – Unbreak', url: 'https://ublockorigin.github.io/uAssets/filters/unbreak.min.txt'};
const easyPrivacy = {id: 'easyprivacy', title: 'EasyPrivacy', url: 'https://easylist.to/easylist/easyprivacy.txt'};
const ublockPrivacy = {id: 'ublock-privacy', title: 'uBlock filters – Privacy', url: 'https://ublockorigin.github.io/uAssets/filters/privacy.min.txt'};
const easyListCookies = {id: 'easylist-cookies', title: 'EasyList – Cookie Notices', url: 'https://secure.fanboy.co.nz/fanboy-cookiemonster.txt'};
export const FIRST_LISTS: readonly FilterList[] = [easyList, ublockAds, ublockUnbreak, easyPrivacy, ublockPrivacy, easyListCookies];

export const CATALOGUE: {recommended: readonly FilterList[]; regional: readonly FilterList[]} = {
  recommended: [
    // Ads
    easyList,
    ublockAds,
    ublockUnbreak,
    {id: 'peter-lowe', title: 'Peter Lowe’s Ad and tracking server list', url: 'https://pgl.yoyo.org/adservers/serverlist.php?hostformat=adblockplus&showintro=1&mimetype=plaintext'},
    // Privacy
    easyPrivacy,
    ublockPrivacy,
    // Cookie notices and other things in the way
    easyListCookies,
    {id: 'easylist-newsletters', title: 'EasyList – Newsletter Notices', url: 'https://easylist.to/easylist/fanboy-newsletter.txt'},
    {id: 'easylist-notifications', title: 'EasyList – Notifications', url: 'https://easylist-downloads.adblockplus.org/fanboy-notifications.txt'},
    {id: 'easylist-social', title: 'EasyList – Social Widgets', url: 'https://easylist.to/easylist/fanboy-social.txt'},
    {id: 'adguard-popups', title: 'AdGuard – Popup Overlays', url: 'https://filters.adtidy.org/extension/ublock/filters/19.txt'},
  ],
  // The languages Aux is written in first, then others in wide use.
  regional: [
    {id: 'de', language: 'de', title: 'EasyList Germany', url: 'https://easylist.to/easylistgermany/easylistgermany.txt'},
    {id: 'es', language: 'es', title: 'EasyList Spanish', url: 'https://easylist-downloads.adblockplus.org/easylistspanish.txt'},
    {id: 'fr', language: 'fr', title: 'Liste FR', url: 'https://easylist-downloads.adblockplus.org/liste_fr.txt'},
    {id: 'it', language: 'it', title: 'EasyList Italy', url: 'https://easylist-downloads.adblockplus.org/easylistitaly.txt'},
    {id: 'ja', language: 'ja', title: 'AdGuard Japanese', url: 'https://filters.adtidy.org/extension/ublock/filters/7.txt'},
    {id: 'ko', language: 'ko', title: 'YousList', url: 'https://raw.githubusercontent.com/yous/YousList/master/youslist.txt'},
    {id: 'pt', language: 'pt', title: 'EasyList Portuguese', url: 'https://easylist-downloads.adblockplus.org/easylistportuguese.txt'},
    {id: 'zh', language: 'zh', title: 'EasyList China', url: 'https://easylist-downloads.adblockplus.org/easylistchina.txt'},
    {id: 'ar', language: 'ar', title: 'Liste AR', url: 'https://easylist-downloads.adblockplus.org/liste_ar.txt'},
    {id: 'he', language: 'he', title: 'EasyList Hebrew', url: 'https://raw.githubusercontent.com/easylist/EasyListHebrew/master/EasyListHebrew.txt'},
    {id: 'hi', language: 'hi', title: 'IndianList', url: 'https://easylist-downloads.adblockplus.org/indianlist.txt'},
    {id: 'id', language: 'id', title: 'ABPindo', url: 'https://raw.githubusercontent.com/ABPindo/indonesianadblockrules/master/subscriptions/abpindo.txt'},
    {id: 'nl', language: 'nl', title: 'EasyList Dutch', url: 'https://easylist-downloads.adblockplus.org/easylistdutch.txt'},
    {id: 'pl', language: 'pl', title: 'EasyList Polish', url: 'https://easylist-downloads.adblockplus.org/easylistpolish.txt'},
    {id: 'ru', language: 'ru', title: 'RU AdList', url: 'https://easylist-downloads.adblockplus.org/ruadlist.txt'},
    {id: 'th', language: 'th', title: 'EasyList Thailand', url: 'https://raw.githubusercontent.com/easylist-thailand/easylist-thailand/master/subscription/easylist-thailand.txt'},
    {id: 'tr', language: 'tr', title: 'AdGuard Turkish', url: 'https://filters.adtidy.org/extension/ublock/filters/13.txt'},
    {id: 'vi', language: 'vi', title: 'ABPVN List', url: 'https://raw.githubusercontent.com/abpvn/abpvn/master/filter/abpvn_ublock.txt'},
  ],
};

/** The one rule for the first lists: a blocker that is on, with no lists and no rules of its own, is given them. */
export const firstLists = (blocker: {enabled: boolean; subscriptions: readonly unknown[]; rules: string}): readonly FilterList[] => (blocker.enabled && blocker.subscriptions.length === 0 && blocker.rules.trim() === '' ? FIRST_LISTS : []);

/** The browser refuses an address it already has; to whoever was adding it, that list is added. */
export const isAlreadyAdded = (failure: unknown): boolean => failure instanceof Error && failure.message.includes('Subscription already exists');
