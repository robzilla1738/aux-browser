#import "pq-broker-choice.h"

#import <Foundation/Foundation.h>

namespace {

constexpr uint64_t kMaxSafeInteger = 9007199254740991;
constexpr NSUInteger kMaxBundleLength = 70000;
constexpr NSUInteger kMaxFeedLength = 16 * 1024 * 1024;

BOOL parseDecimal(NSString *text, uint64_t *value) {
    if (text.length == 0 || (text.length > 1 && [text characterAtIndex:0] == '0')) return NO;
    uint64_t parsed = 0;
    for (NSUInteger i = 0; i < text.length; ++i) {
        unichar digit = [text characterAtIndex:i];
        if (digit < '0' || digit > '9' || parsed > (kMaxSafeInteger - (digit - '0')) / 10) return NO;
        parsed = parsed * 10 + (digit - '0');
    }
    if (parsed == 0) return NO;
    *value = parsed;
    return YES;
}

NSString *singleChildValue(NSXMLElement *parent, NSString *name) {
    NSArray<NSXMLElement *> *children = [parent elementsForName:name];
    return children.count == 1 ? children[0].stringValue : nil;
}

BOOL artifactName(NSString *name) {
    if (name.length == 0 || name.length > 160) return NO;
    for (NSUInteger i = 0; i < name.length; ++i) {
        unichar ch = [name characterAtIndex:i];
        if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') ||
            (ch >= '0' && ch <= '9') || ch == '.' || ch == '_' || ch == '-') continue;
        return NO;
    }
    unichar first = [name characterAtIndex:0];
    return (first >= 'A' && first <= 'Z') || (first >= 'a' && first <= 'z') ||
        (first >= '0' && first <= '9');
}

NSData *canonicalBundle(NSString *encoded) {
    if (encoded.length == 0 || encoded.length > 93000) return nil;
    NSData *decoded = [[NSData alloc] initWithBase64EncodedString:encoded options:0];
    return decoded.length > 0 && decoded.length <= kMaxBundleLength &&
        [[decoded base64EncodedStringWithOptions:0] isEqualToString:encoded] ? decoded : nil;
}

// Exactly the origin the broker was built for: https://withaux.com in every release (pq-updater-build.mjs and
// release assembly refuse any other), a loopback HTTP origin only in a disposable fixture's build.
BOOL allowedDownloadOrigin(NSURLComponents *url, NSURLComponents *origin) {
    return url.scheme != nil && [url.scheme isEqualToString:origin.scheme] &&
        [url.host isEqualToString:origin.host] &&
        ((url.port == nil && origin.port == nil) || [url.port isEqualToNumber:origin.port]);
}

NSString *selectedArtifactName(NSString *selectedURL, NSString *installedOrigin) {
    NSURLComponents *url = [NSURLComponents componentsWithString:selectedURL];
    NSURLComponents *origin = [NSURLComponents componentsWithString:installedOrigin];
    if (url == nil || origin == nil || !allowedDownloadOrigin(url, origin) ||
        url.user != nil || url.password != nil || url.query != nil || url.fragment != nil ||
        origin.user != nil || origin.password != nil || origin.query != nil ||
        origin.fragment != nil || origin.path.length != 0 ||
        ![url.string isEqualToString:selectedURL]) return nil;
    NSString *name = url.path.lastPathComponent;
    return artifactName(name) && [url.percentEncodedPath.lastPathComponent isEqualToString:name] ? name : nil;
}

}  // namespace

AuxPqArchiveReader *AuxPqOpenSelectedArchive(
    const uint8_t *feed_bundle, size_t feed_bundle_length,
    const uint8_t *feed_body, size_t feed_body_length,
    const uint8_t *archive_bundle, size_t archive_bundle_length,
    const char *selected_url, const char *installed_origin,
    const AuxPqReleaseTrust *trust, int archive_fd) {
    @autoreleasepool {
        if (!feed_bundle || !feed_body || !archive_bundle || !selected_url ||
            !installed_origin || !trust || trust->selected_build || trust->selected_version ||
            archive_fd < 0 || feed_bundle_length > kMaxBundleLength ||
            archive_bundle_length > kMaxBundleLength || feed_body_length > kMaxFeedLength) return nullptr;
        if (!AuxPqVerifyFeed(feed_bundle, feed_bundle_length, trust, AUX_PQ_FEED_ARTIFACT,
                             feed_body, feed_body_length)) return nullptr;
        NSData *feed = [NSData dataWithBytes:feed_body length:feed_body_length];
        NSString *xml = [[NSString alloc] initWithData:feed encoding:NSUTF8StringEncoding];
        if (xml == nil || ![[xml dataUsingEncoding:NSUTF8StringEncoding] isEqualToData:feed] ||
            [xml containsString:@"<!DOCTYPE"] || [xml containsString:@"<!ENTITY"]) return nullptr;
        NSError *error = nil;
        NSXMLDocument *document = [[NSXMLDocument alloc] initWithData:feed
            options:NSXMLNodeLoadExternalEntitiesNever error:&error];
        NSXMLElement *root = document.rootElement;
        if (document == nil || error != nil || ![root.name isEqualToString:@"rss"] ||
            ![[root namespaceForPrefix:@"sparkle"].stringValue
                isEqualToString:@"http://www.andymatuschak.org/xml-namespaces/sparkle"]) return nullptr;
        NSArray<NSXMLElement *> *channels = [root elementsForName:@"channel"];
        if (channels.count != 1) return nullptr;
        NSArray<NSXMLElement *> *items = [channels[0] elementsForName:@"item"];
        if (items.count != 1) return nullptr;
        NSXMLElement *item = items[0];
        uint64_t build = 0;
        NSString *version = singleChildValue(item, @"sparkle:shortVersionString");
        if (!parseDecimal(singleChildValue(item, @"sparkle:version"), &build) || version.length == 0) return nullptr;
        NSString *selectedURL = [NSString stringWithUTF8String:selected_url];
        NSString *origin = [NSString stringWithUTF8String:installed_origin];
        NSString *name = selectedArtifactName(selectedURL, origin);
        if (name == nil) return nullptr;
        NSData *expectedBundle = [NSData dataWithBytes:archive_bundle length:archive_bundle_length];
        NSError *xpathError = nil;
        NSArray<NSXMLNode *> *enclosures = [item nodesForXPath:@".//enclosure" error:&xpathError];
        if (enclosures == nil || xpathError != nil || enclosures.count == 0) return nullptr;
        uint64_t selectedLength = 0;
        NSUInteger matches = 0;
        for (NSXMLNode *node in enclosures) {
            if (![node isKindOfClass:NSXMLElement.class]) return nullptr;
            NSXMLElement *enclosure = (NSXMLElement *)node;
            NSString *url = [[enclosure attributeForName:@"url"] stringValue];
            if (![url isEqualToString:selectedURL]) continue;
            NSString *length = [[enclosure attributeForName:@"length"] stringValue];
            NSData *bundle = canonicalBundle([[enclosure attributeForName:@"sparkle:auxPqBundle"] stringValue]);
            if (!parseDecimal(length, &selectedLength) || ![bundle isEqualToData:expectedBundle]) return nullptr;
            ++matches;
        }
        if (matches != 1) return nullptr;
        AuxPqReleaseTrust archiveTrust = *trust;
        archiveTrust.selected_build = build;
        archiveTrust.selected_version = version.UTF8String;
        AuxPqArchiveReader *reader = AuxPqOpenArchiveReader(archive_bundle, archive_bundle_length,
            &archiveTrust, name.UTF8String, archive_fd);
        if (reader == nullptr) return nullptr;
        if (AuxPqArchiveReaderLength(reader) != selectedLength) {
            AuxPqCloseArchiveReader(reader);
            return nullptr;
        }
        return reader;
    }
}
