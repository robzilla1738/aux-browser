#pragma once
#include <stdbool.h>

/// Whether the daemon, this process's parent, answers that it started this process as its Computer Use helper.
bool AuxOwnerStartedThisProcess(void);

/// Whether this process's code is signed under `identifier`.
bool AuxSignedAs(const char *identifier);
