#ifndef AUX_PQ_BROKER_IDENTITY_H_
#define AUX_PQ_BROKER_IDENTITY_H_

#import <Foundation/Foundation.h>

// The exact Developer ID-signed process at each end of the broker's XPC connection,
// signed by AUX_SIGNING_TEAM.
FOUNDATION_EXPORT NSString *const AuxPqAutoupdateRequirement;
FOUNDATION_EXPORT NSString *const AuxPqFloorBrokerRequirement;

#endif  // AUX_PQ_BROKER_IDENTITY_H_
