#ifndef AUX_PQ_BROKER_LEASE_H_
#define AUX_PQ_BROKER_LEASE_H_

#ifdef __cplusplus
extern "C" {
#endif

typedef struct AuxPqBrokerLease AuxPqBrokerLease;

// The install lease for one app bundle, a lock file in the broker's private lease directory named by
// `bundle_key` (64 lowercase hex digits). The installer keeps a duplicate locked descriptor from the
// broker's decision through final commit or abort, so a broker crash doesn't release it. While another
// install of the same bundle holds it this returns NULL at once and that update waits for the next check;
// installs of other bundles never wait on it.
AuxPqBrokerLease *AuxPqBrokerLeaseAcquire(int container_fd, const char *bundle_key);
int AuxPqBrokerLeaseDuplicateFD(const AuxPqBrokerLease *lease);
// Runs `operation` under the directory's floor lock: the short read, check and append every broker
// serializes on, whichever bundle it installs.
int AuxPqBrokerLeaseRunExclusive(void *lease, int (*operation)(void *), void *context);
void AuxPqBrokerLeaseRelease(AuxPqBrokerLease *lease);

#ifdef __cplusplus
}
#endif

#endif  // AUX_PQ_BROKER_LEASE_H_
