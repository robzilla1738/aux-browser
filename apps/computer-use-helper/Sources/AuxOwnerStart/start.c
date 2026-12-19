#include "AuxOwnerStart.h"
#include <mach/mach.h>
#include <servers/bootstrap.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

// Ask the daemon to verify that this process is the helper it launched.
// The kernel's audit trailer identifies each sender. The helper accepts
// a response only from its parent process.
enum { kAsk = 0x41757801, kAnswer = 0x41757802, kAnswerWaitMs = 5000 };

bool AuxOwnerStartedThisProcess(void) {
  const pid_t parent = getppid();
  char name[96];
  snprintf(name, sizeof name, "dev.aux.browser.daemon.computer-use.start.%d", parent);
  mach_port_t service = MACH_PORT_NULL, answers = MACH_PORT_NULL;
  if (parent <= 1 || bootstrap_look_up(bootstrap_port, name, &service) != KERN_SUCCESS) return false;
  if (mach_port_allocate(mach_task_self(), MACH_PORT_RIGHT_RECEIVE, &answers) != KERN_SUCCESS) return false;
  mach_msg_header_t ask = {.msgh_bits = MACH_MSGH_BITS(MACH_MSG_TYPE_COPY_SEND, MACH_MSG_TYPE_MAKE_SEND_ONCE), .msgh_size = sizeof ask,
                           .msgh_remote_port = service, .msgh_local_port = answers, .msgh_id = kAsk};
  struct { mach_msg_header_t header; mach_msg_audit_trailer_t trailer; } answer = {0};
  // Refused, the daemon drops the question, and the kernel's notice of that arrives instead (from no process).
  const bool answered = mach_msg(&ask, MACH_SEND_MSG | MACH_SEND_TIMEOUT, sizeof ask, 0, MACH_PORT_NULL, kAnswerWaitMs, MACH_PORT_NULL) == KERN_SUCCESS
    && mach_msg(&answer.header, MACH_RCV_MSG | MACH_RCV_TIMEOUT | MACH_RCV_TRAILER_TYPE(MACH_MSG_TRAILER_FORMAT_0) | MACH_RCV_TRAILER_ELEMENTS(MACH_RCV_TRAILER_AUDIT),
                0, sizeof answer, answers, kAnswerWaitMs, MACH_PORT_NULL) == KERN_SUCCESS
    && answer.header.msgh_id == kAnswer && answer.header.msgh_size == sizeof(mach_msg_header_t) && !(answer.header.msgh_bits & MACH_MSGH_BITS_COMPLEX)
    && answer.trailer.msgh_trailer_size >= sizeof(mach_msg_audit_trailer_t)
    // audit_token_to_pid: the pid is the token's sixth value.
    && (pid_t)answer.trailer.msgh_audit.val[5] == parent && getppid() == parent;
  mach_port_mod_refs(mach_task_self(), answers, MACH_PORT_RIGHT_RECEIVE, -1);
  mach_port_deallocate(mach_task_self(), service);
  return answered;
}

// The kernel's own record of a process's signature; the SDK has no header for it.
extern int csops(pid_t pid, unsigned int ops, void *useraddr, size_t usersize);
enum { kCsOpsIdentity = 11 };

bool AuxSignedAs(const char *identifier) {
  // An eight-byte header (magic, length), then the identifier.
  struct { uint32_t magic, length; char identifier[1024]; } blob = {0};
  return csops(getpid(), kCsOpsIdentity, &blob, sizeof blob - 1) == 0 && strcmp(blob.identifier, identifier) == 0;
}
