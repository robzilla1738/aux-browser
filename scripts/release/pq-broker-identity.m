#import "pq-broker-identity.h"

#ifndef AUX_SIGNING_TEAM
#error "Build the updater with the same AUX_SIGNING_TEAM as the app"
#endif

NSString *const AuxPqAutoupdateRequirement =
    @"identifier \"org.sparkle-project.Sparkle.Autoupdate\" and anchor apple generic "
     "and certificate 1[field.1.2.840.113635.100.6.2.6] exists "
     "and certificate leaf[field.1.2.840.113635.100.6.1.13] exists "
     "and certificate leaf[subject.OU] = \"" AUX_SIGNING_TEAM "\"";

NSString *const AuxPqFloorBrokerRequirement =
    @"identifier \"dev.aux.browser.pq-floor-broker\" and anchor apple generic "
     "and certificate 1[field.1.2.840.113635.100.6.2.6] exists "
     "and certificate leaf[field.1.2.840.113635.100.6.1.13] exists "
     "and certificate leaf[subject.OU] = \"" AUX_SIGNING_TEAM "\"";
