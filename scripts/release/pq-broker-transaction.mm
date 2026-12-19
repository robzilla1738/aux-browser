#import "pq-broker-transaction.h"

#import "pq-broker-choice.h"

#import <Foundation/Foundation.h>

int AuxPqBrokerAcceptSelectedArchive(
    const uint8_t *feed_bundle, size_t feed_bundle_length,
    const uint8_t *feed_body, size_t feed_body_length,
    const uint8_t *archive_bundle, size_t archive_bundle_length,
    const char *selected_url, const char *installed_origin,
    const AuxPqReleaseTrust *installed_trust,
    AuxPqKeychainFloorContext *floor_context, int archive_fd,
    const AuxPqReleaseFloor *required_release,
    AuxPqReleaseFloor *accepted_floor) {
    @autoreleasepool {
        if (!installed_trust || !floor_context || !accepted_floor ||
            !installed_trust->channel || !floor_context->kind ||
            !floor_context->channel || installed_trust->selected_build ||
            installed_trust->selected_version ||
            floor_context->maximum_epoch != installed_trust->root_count ||
            floor_context->minimum_sequence != installed_trust->minimum_sequence ||
            floor_context->minimum_build != installed_trust->minimum_build ||
            floor_context->minimum_epoch != installed_trust->minimum_epoch ||
            !CFEqual(floor_context->kind, CFSTR("mac"))) return 0;
        CFStringRef channel = CFStringCreateWithCString(kCFAllocatorDefault,
            installed_trust->channel, kCFStringEncodingUTF8);
        if (channel == nullptr) return 0;
        const bool sameChannel = floor_context->channel && CFEqual(floor_context->channel, channel);
        CFRelease(channel);
        if (!sameChannel) return 0;
        AuxPqReleaseTrust trust = *installed_trust;
        trust.read_floor = AuxPqReadKeychainFloor;
        trust.floor_context = floor_context;
        AuxPqArchiveReader *reader = AuxPqOpenSelectedArchive(
            feed_bundle, feed_bundle_length, feed_body, feed_body_length,
            archive_bundle, archive_bundle_length, selected_url, installed_origin,
            &trust, archive_fd);
        if (reader == nullptr) return 0;
        AuxPqReleaseFloor candidate = {0, 0, 0};
        const int valid = AuxPqArchiveReaderAcceptedFloor(reader, &candidate) &&
            (!required_release || (required_release->sequence == candidate.sequence &&
                required_release->build == candidate.build &&
                required_release->epoch == candidate.epoch)) &&
            AuxPqAdvanceKeychainFloor(floor_context, reader);
        AuxPqCloseArchiveReader(reader);
        if (!valid) return 0;
        *accepted_floor = candidate;
        return 1;
    }
}
