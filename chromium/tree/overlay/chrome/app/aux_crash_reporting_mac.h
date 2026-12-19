// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_APP_AUX_CRASH_REPORTING_MAC_H_
#define CHROME_APP_AUX_CRASH_REPORTING_MAC_H_

// Browser-process controls for Aux's explicit crash-report upload choice.
namespace aux_crash_reporting {

bool HasConfiguredEndpoint();
bool HasUserChoice();
bool HasConsent();
bool SetConsent(bool consent);

}  // namespace aux_crash_reporting

#endif  // CHROME_APP_AUX_CRASH_REPORTING_MAC_H_
