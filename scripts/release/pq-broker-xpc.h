#ifndef AUX_PQ_BROKER_XPC_H_
#define AUX_PQ_BROKER_XPC_H_

#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

@protocol AuxPqFloorBrokerXPC
- (void)acceptFeedBundle:(NSData *)feedBundle body:(NSData *)body
          archiveBundle:(NSData *)archiveBundle selectedURL:(NSString *)selectedURL
          archiveHandle:(NSFileHandle *)archiveHandle hostBundlePath:(NSString *)hostBundlePath
              withReply:(void (^)(BOOL accepted, uint64_t sequence, uint64_t build,
                  uint64_t epoch, uint64_t device, uint64_t inode, uint64_t size,
                  NSFileHandle * _Nullable installLease))reply;
@end

NS_ASSUME_NONNULL_END

#endif  // AUX_PQ_BROKER_XPC_H_
