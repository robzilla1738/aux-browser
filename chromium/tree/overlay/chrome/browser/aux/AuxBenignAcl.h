#ifndef AUX_BENIGN_ACL_H_
#define AUX_BENIGN_ACL_H_
#include <errno.h>
#include <sys/acl.h>
// True when an extended ACL can only take access away: every entry is a deny. A deny (such as
// "everyone deny delete", or one inherited from a backup or management tool) never lets another
// principal read or write, so it is as private as no ACL. An allow entry for anyone still refuses,
// as does an ACL that can't be read or validated. The Swift side is auxDenyOnlyACL.
inline bool AuxDenyOnlyAcl(acl_t acl) {
  if (!acl || acl_valid(acl) != 0) return false;
  acl_entry_t entry = nullptr;
  for (int which = ACL_FIRST_ENTRY;; which = ACL_NEXT_ENTRY) {
    errno = 0;
    if (acl_get_entry(acl, which, &entry) != 0 || !entry) return errno == EINVAL;
    acl_tag_t tag = ACL_UNDEFINED_TAG;
    if (acl_get_tag_type(entry, &tag) != 0 || tag != ACL_EXTENDED_DENY) return false;
  }
}
// The descriptor's extended ACL is absent or deny-only.
inline bool AuxDescriptorAclDenyOnly(int fd) {
  errno = 0;
  acl_t acl = acl_get_fd_np(fd, ACL_TYPE_EXTENDED);
  if (!acl) return errno == ENOENT;
  const bool benign = AuxDenyOnlyAcl(acl);
  acl_free(acl);
  return benign;
}
#endif
