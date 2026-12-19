#import "pq-keychain-floor.h"

#import <Foundation/Foundation.h>
#import <LocalAuthentication/LocalAuthentication.h>

static const uint64_t kMaxSafeInteger = 9007199254740991ULL;

static BOOL validNumber(uint64_t value) { return value > 0 && value <= kMaxSafeInteger; }

static BOOL validContext(AuxPqKeychainFloorContext *context)
{
    if (context == NULL || context->service == NULL || context->access_group == NULL ||
        context->kind == NULL || context->channel == NULL ||
        context->copy_matching == NULL || context->add_item == NULL ||
        !validNumber(context->minimum_sequence) || !validNumber(context->minimum_build) ||
        !validNumber(context->minimum_epoch) || !validNumber(context->maximum_epoch) ||
        context->minimum_epoch > context->maximum_epoch) return NO;
    NSString *kind = (__bridge NSString *)context->kind;
    NSString *channel = (__bridge NSString *)context->channel;
    return (([kind isEqualToString:@"mac"] || [kind isEqualToString:@"cli"]) &&
            ([channel isEqualToString:@"stable"] || [channel isEqualToString:@"beta"]) &&
            [(__bridge NSString *)context->service length] > 0 &&
            [(__bridge NSString *)context->access_group length] > 0);
}

static NSDictionary *baseQuery(AuxPqKeychainFloorContext *context)
{
    LAContext *authentication = [[LAContext alloc] init];
    authentication.interactionNotAllowed = YES;
    return @{(__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
             (__bridge id)kSecAttrService: (__bridge id)context->service,
             (__bridge id)kSecAttrAccessGroup: (__bridge id)context->access_group,
             (__bridge id)kSecUseDataProtectionKeychain: @YES,
             (__bridge id)kSecAttrSynchronizable: @NO,
             (__bridge id)kSecUseAuthenticationContext: authentication};
}

static BOOL parseNumber(NSString *text, uint64_t *out)
{
    if (text.length == 0 || (text.length > 1 && [text characterAtIndex:0] == '0')) return NO;
    uint64_t value = 0;
    for (NSUInteger index = 0; index < text.length; ++index) {
        unichar digit = [text characterAtIndex:index];
        if (digit < '0' || digit > '9' || value > (kMaxSafeInteger - (digit - '0')) / 10) return NO;
        value = value * 10 + (digit - '0');
    }
    if (!validNumber(value)) return NO;
    *out = value;
    return YES;
}

static BOOL parseRecord(id item, AuxPqKeychainFloorContext *context, AuxPqReleaseFloor *floor)
{
    if (![item isKindOfClass:NSDictionary.class]) return NO;
    id account = item[(__bridge id)kSecAttrAccount];
    id data = item[(__bridge id)kSecValueData];
    if (![account isKindOfClass:NSString.class] || ![data isKindOfClass:NSData.class]) return NO;
    NSString *name = account;
    NSData *expected = [name dataUsingEncoding:NSUTF8StringEncoding];
    if (expected == nil || ![expected isEqualToData:data]) return NO;
    NSArray<NSString *> *parts = [name componentsSeparatedByString:@"."];
    if (parts.count != 6 || ![parts[0] isEqualToString:@"aux-pq-floor-v1"] ||
        ![parts[1] isEqualToString:(__bridge NSString *)context->kind] ||
        ![parts[2] isEqualToString:(__bridge NSString *)context->channel] ||
        !parseNumber(parts[3], &floor->sequence) ||
        !parseNumber(parts[4], &floor->build) ||
        !parseNumber(parts[5], &floor->epoch) || floor->epoch > context->maximum_epoch) return NO;
    return YES;
}

int AuxPqReadKeychainFloor(void *value, AuxPqReleaseFloor *out_floor)
{
    AuxPqKeychainFloorContext *context = value;
    if (!validContext(context) || out_floor == NULL) return 0;
    NSMutableDictionary *query = [baseQuery(context) mutableCopy];
    query[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitAll;
    query[(__bridge id)kSecReturnAttributes] = @YES;
    query[(__bridge id)kSecReturnData] = @YES;
    CFTypeRef raw = NULL;
    OSStatus status = context->copy_matching((__bridge CFDictionaryRef)query, &raw);
    if (status == errSecItemNotFound && raw == NULL) {
        *out_floor = (AuxPqReleaseFloor){0, 0, 0};
        return 1;
    }
    if (status != errSecSuccess || raw == NULL) { if (raw != NULL) CFRelease(raw); return 0; }
    id result = CFBridgingRelease(raw);
    if (![result isKindOfClass:NSArray.class]) return 0;
    AuxPqReleaseFloor maximum = {0, 0, 0};
    for (id item in result) {
        AuxPqReleaseFloor record = {0, 0, 0};
        if (!parseRecord(item, context, &record)) return 0;
        maximum.sequence = MAX(maximum.sequence, record.sequence);
        maximum.build = MAX(maximum.build, record.build);
        maximum.epoch = MAX(maximum.epoch, record.epoch);
    }
    if (maximum.sequence == 0) return 0;
    *out_floor = maximum;
    return 1;
}

typedef struct {
    AuxPqKeychainFloorContext *context;
    AuxPqReleaseFloor candidate;
} AdvanceOperation;

static int advanceExclusive(void *value)
{
    AdvanceOperation *operation = value;
    AuxPqKeychainFloorContext *context = operation->context;
    AuxPqReleaseFloor stored = {0, 0, 0};
    if (!AuxPqReadKeychainFloor(context, &stored)) return 0;
    uint64_t sequence = MAX(context->minimum_sequence, stored.sequence);
    uint64_t build = MAX(context->minimum_build, stored.build);
    uint64_t epoch = MAX(context->minimum_epoch, stored.epoch);
    AuxPqReleaseFloor candidate = operation->candidate;
    if (candidate.sequence < sequence || candidate.build < build || candidate.epoch < epoch ||
        !validNumber(candidate.sequence) || !validNumber(candidate.build) ||
        !validNumber(candidate.epoch) || candidate.epoch > context->maximum_epoch) return 0;
    NSString *account = [NSString stringWithFormat:@"aux-pq-floor-v1.%@.%@.%llu.%llu.%llu",
        (__bridge NSString *)context->kind, (__bridge NSString *)context->channel,
        candidate.sequence, candidate.build, candidate.epoch];
    NSMutableDictionary *attributes = [baseQuery(context) mutableCopy];
    attributes[(__bridge id)kSecAttrAccount] = account;
    attributes[(__bridge id)kSecValueData] = [account dataUsingEncoding:NSUTF8StringEncoding];
    attributes[(__bridge id)kSecAttrAccessible] = (__bridge id)kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly;
    OSStatus status = context->add_item((__bridge CFDictionaryRef)attributes, NULL);
    if (status != errSecSuccess && status != errSecDuplicateItem) return 0;
    AuxPqReleaseFloor visible = {0, 0, 0};
    return AuxPqReadKeychainFloor(context, &visible) &&
        visible.sequence >= candidate.sequence && visible.build >= candidate.build &&
        visible.epoch >= candidate.epoch;
}

int AuxPqAdvanceKeychainFloor(AuxPqKeychainFloorContext *context, const AuxPqArchiveReader *reader)
{
    if (!validContext(context) || context->run_exclusive == NULL) return 0;
    AuxPqReleaseFloor candidate = {0, 0, 0};
    if (!AuxPqArchiveReaderAcceptedFloor(reader, &candidate)) return 0;
    AdvanceOperation operation = {context, candidate};
    return context->run_exclusive(context->exclusive_context, advanceExclusive, &operation);
}
