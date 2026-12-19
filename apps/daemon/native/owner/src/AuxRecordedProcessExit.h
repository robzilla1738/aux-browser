// a24: whether a process recorded by pid and birth time has exited.
// 1: exited (no process has the pid, or the one that has it was born at another
// time, so the pid was reused). 0: the recorded process is still alive.
// -1: unknown. Callers settle a record only on 1.
#ifndef AUX_RECORDED_PROCESS_EXIT_H_
#define AUX_RECORDED_PROCESS_EXIT_H_

#include <libproc.h>
#include <sys/proc.h>
#include <sys/sysctl.h>
#include <sys/time.h>
#include <cstdint>

inline int32_t AuxRecordedProcessHasExited(int32_t pid, uint64_t seconds, uint64_t microseconds) {
  if (pid <= 1 || !seconds || microseconds >= 1'000'000) return -1;
  proc_bsdinfo info{};
  if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) == sizeof(info)) {
    if (info.pbi_pid != static_cast<uint32_t>(pid) || !info.pbi_start_tvsec ||
        info.pbi_start_tvusec >= 1'000'000) return -1;
    return info.pbi_start_tvsec != seconds || info.pbi_start_tvusec != microseconds ? 1 : 0;
  }
  // proc_pidinfo can't read another user's process (EPERM), and kill(pid, 0)
  // can't tell it from a live one, but the kernel's process table gives every
  // process's birth time to any user.
  int mib[] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, pid};
  kinfo_proc process{};
  size_t size = sizeof(process);
  if (sysctl(mib, 4, &process, &size, nullptr, 0) != 0) return -1;
  if (size == 0) return 1;
  const timeval birth = process.kp_proc.p_starttime;
  if (size != sizeof(process) || process.kp_proc.p_pid != pid || birth.tv_sec <= 0 ||
      birth.tv_usec < 0 || birth.tv_usec >= 1'000'000) return -1;
  return static_cast<uint64_t>(birth.tv_sec) != seconds ||
                 static_cast<uint64_t>(birth.tv_usec) != microseconds
             ? 1
             : 0;
}

#endif  // AUX_RECORDED_PROCESS_EXIT_H_
