#include "pq-broker-lease.h"

#include <fcntl.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

#include <cstring>

int main(int argc, const char *argv[]) {
  if (argc != 2) return 2;
  int channel[2];
  if (socketpair(AF_UNIX, SOCK_DGRAM, 0, channel) != 0) return 2;
  const pid_t child = fork();
  if (child < 0) return 2;
  if (child == 0) {
    close(channel[0]);
    char byte;
    struct iovec body = {&byte, 1};
    alignas(struct cmsghdr) char control[CMSG_SPACE(sizeof(int))];
    struct msghdr message = {};
    message.msg_iov = &body;
    message.msg_iovlen = 1;
    message.msg_control = control;
    message.msg_controllen = sizeof(control);
    if (recvmsg(channel[1], &message, 0) != 1) _exit(2);
    struct cmsghdr *entry = CMSG_FIRSTHDR(&message);
    if (!entry || entry->cmsg_level != SOL_SOCKET || entry->cmsg_type != SCM_RIGHTS ||
        entry->cmsg_len != CMSG_LEN(sizeof(int))) _exit(2);
    int retained;
    std::memcpy(&retained, CMSG_DATA(entry), sizeof(retained));
    if (retained < 0 || write(channel[1], "r", 1) != 1 || read(channel[1], &byte, 1) != 1) _exit(2);
    close(retained);
    close(channel[1]);
    _exit(0);
  }
  close(channel[1]);
  const int directory = open(argv[1], O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  if (directory < 0) return 2;
  AuxPqBrokerLease *lease = AuxPqBrokerLeaseAcquire(directory, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  if (!lease) return 2;
  const int sent = AuxPqBrokerLeaseDuplicateFD(lease);
  if (sent < 0) return 2;
  char byte = 'l';
  struct iovec body = {&byte, 1};
  alignas(struct cmsghdr) char control[CMSG_SPACE(sizeof(int))] = {};
  struct msghdr message = {};
  message.msg_iov = &body;
  message.msg_iovlen = 1;
  message.msg_control = control;
  message.msg_controllen = sizeof(control);
  struct cmsghdr *entry = CMSG_FIRSTHDR(&message);
  entry->cmsg_level = SOL_SOCKET;
  entry->cmsg_type = SCM_RIGHTS;
  entry->cmsg_len = CMSG_LEN(sizeof(int));
  std::memcpy(CMSG_DATA(entry), &sent, sizeof(sent));
  if (sendmsg(channel[0], &message, 0) != 1 || read(channel[0], &byte, 1) != 1) return 2;
  close(sent);
  AuxPqBrokerLeaseRelease(lease);
  const int contender = openat(directory, "aux-pq-install-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.lock", O_RDONLY | O_NOFOLLOW);
  if (contender < 0) return 2;
  if (flock(contender, LOCK_EX | LOCK_NB) == 0) return 1;
  if (write(channel[0], "x", 1) != 1) return 2;
  int status;
  if (waitpid(child, &status, 0) != child || !WIFEXITED(status) || WEXITSTATUS(status) != 0 ||
      flock(contender, LOCK_EX | LOCK_NB) != 0) return 1;
  close(contender);
  close(directory);
  close(channel[0]);
  return 0;
}
