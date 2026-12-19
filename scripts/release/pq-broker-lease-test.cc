#include "pq-broker-lease.h"

#include <fcntl.h>
#include <unistd.h>

#include <cstdio>
#include <cstring>

// lease DIR KEY hold|try|floor: hold the bundle's install lease until stdin closes; take it and let go;
// or take it and hold the shared floor lock until stdin closes. Exit 1 when the lease isn't granted.
static int HoldUntilEOF(void *) {
  std::puts("floor");
  std::fflush(stdout);
  while (getchar() != EOF) {}
  return 1;
}

int main(int argc, const char *argv[]) {
  if (argc != 4) return 2;
  const int directory = open(argv[1], O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  if (directory < 0) return 2;
  AuxPqBrokerLease *lease = AuxPqBrokerLeaseAcquire(directory, argv[2]);
  close(directory);
  if (!lease) return 1;
  int status = 0;
  if (std::strcmp(argv[3], "hold") == 0) {
    std::puts("held");
    std::fflush(stdout);
    while (getchar() != EOF) {}
  } else if (std::strcmp(argv[3], "floor") == 0) {
    status = AuxPqBrokerLeaseRunExclusive(lease, HoldUntilEOF, nullptr) ? 0 : 3;
  }
  AuxPqBrokerLeaseRelease(lease);
  return status;
}
