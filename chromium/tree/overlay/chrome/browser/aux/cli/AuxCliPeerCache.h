#pragma once
#include "AuxCliSealedImages.h"
#include <bsm/audit.h>
#include <unistd.h>
#include <algorithm>
#include <cstddef>
#include <iterator>
#include <mutex>
#include <span>
#include <utility>
#include <vector>

namespace aux::cli {

inline bool SamePeerBirth(const PeerBirth& a, const PeerBirth& b) {
  return a.pid == b.pid && a.version == b.version &&
         a.seconds == b.seconds && a.microseconds == b.microseconds;
}

inline bool SameAuditToken(const audit_token_t& a, const audit_token_t& b) {
  return std::ranges::equal(std::span(a.val), std::span(b.val));
}

// Process-bound, thread-safe LRU cache of verified peer SecCodeRef handles,
// keyed by (role, full Mach audit_token_t, PeerBirth).
//
// Security invariant:
// - Never skips live code-signing validation: every cache hit still invokes
//   `validate_handle` (SecCodeCheckValidity + CDHash check on the retained
//   SecCodeRef) and immediately evicts and rejects on failure.
// - Cache lookup requires exact 32-byte audit_token_t equality (pid,
//   pidversion, euid, auid, asid, ...) AND exact PeerBirth equality.
// - Never trusts cached entries across fork() (checks getpid() == owner_pid_).
// - Cold acquisition runs unlocked and requires a post-acquisition birth
//   confirmation before caching, preventing PID-reuse TOCTOU.
template <class Handle, size_t kCapacity = 16>
class VerifiedPeerCache final {
 public:
  explicit VerifiedPeerCache(pid_t owner_pid = getpid())
      : owner_pid_(owner_pid) {}

  template <class ValidateFn, class AcquireFn, class ConfirmBirthFn>
  bool Verify(int target_role,
              audit_token_t token,
              const PeerBirth& birth,
              ValidateFn&& validate_handle,
              AcquireFn&& acquire_handle,
              ConfirmBirthFn&& confirm_birth) {
    if (getpid() != owner_pid_) {
      std::lock_guard<std::mutex> lock(mutex_);
      ++rejections_;
      return false;
    }

    {
      std::lock_guard<std::mutex> lock(mutex_);
      for (auto it = entries_.begin(); it != entries_.end(); ++it) {
        if (it->target_role != target_role ||
            !SamePeerBirth(it->birth, birth) ||
            !SameAuditToken(it->token, token)) {
          continue;
        }
        if (!validate_handle(it->handle)) {
          entries_.erase(it);
          ++rejections_;
          return false;
        }
        if (std::next(it) != entries_.end()) {
          std::rotate(it, std::next(it), entries_.end());
        }
        ++hits_;
        return true;
      }
    }

    // Cache miss: run cold acquisition unlocked so concurrent peers do not
    // serialize on Security.framework guest lookup.
    Handle handle = acquire_handle();
    if (!handle || !confirm_birth()) {
      std::lock_guard<std::mutex> lock(mutex_);
      ++rejections_;
      return false;
    }

    std::lock_guard<std::mutex> lock(mutex_);
    if (getpid() != owner_pid_) {
      ++rejections_;
      return false;
    }
    // Evict any stale entry for the same (role, pid) (e.g. recycled PID) or
    // an entry inserted concurrently for this same peer.
    std::erase_if(entries_, [&](const Entry& existing) {
      return existing.target_role == target_role &&
             existing.birth.pid == birth.pid;
    });
    if (entries_.size() >= kCapacity) {
      entries_.erase(entries_.begin());
    }
    entries_.push_back(Entry{target_role, token, birth, std::move(handle)});
    ++misses_;
    return true;
  }

  size_t hits() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return hits_;
  }
  size_t misses() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return misses_;
  }
  size_t rejections() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return rejections_;
  }
  size_t size() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return entries_.size();
  }

 private:
  struct Entry {
    int target_role = 0;
    audit_token_t token{};
    PeerBirth birth{};
    Handle handle;
  };

  const pid_t owner_pid_;
  mutable std::mutex mutex_;
  std::vector<Entry> entries_;
  size_t hits_ = 0;
  size_t misses_ = 0;
  size_t rejections_ = 0;
};

}  // namespace aux::cli
