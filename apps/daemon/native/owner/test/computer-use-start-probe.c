// The helper's start question alone, as a process: exits as the helper does, 0 answered and 77 refused.
#include "AuxOwnerStart.h"

int main(void) { return AuxOwnerStartedThisProcess() ? 0 : 77; }
