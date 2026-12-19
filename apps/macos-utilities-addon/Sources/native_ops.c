// Native macOS performance bindings for aux-macos-utilities.node:
// - clonefile(src, dst): Promise<void>
// - processTable(): ProcessEntry[]
// - listListeners(): ListenerEntry[]
// - openpty(cols?, rows?): { masterFd, slaveFd, ttyName }
// - resizePty(fd, cols, rows): void
// - mdQuery(query, limit?, signalOrOptions?): Promise<SpotlightResult[]>
// - fileIcons(paths, size?): Promise<(string | null)[]>
#include "addon_internal.h"

#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <limits.h>
#include <netinet/in.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/clonefile.h>
#include <sys/ioctl.h>
#include <sys/proc_info.h>
#include <sys/socket.h>
#include <termios.h>
#include <unistd.h>
#include <util.h>

// From XNU <netinet/in_pcb.h>: restricts an AF_INET6 socket to IPv6 only.
#define AUX_IN6P_IPV6_V6ONLY 0x00008000u

static bool read_int_in_range(napi_env env, napi_value value, int min_val, int max_val, int *out) {
  napi_valuetype type = napi_undefined;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_number) return false;
  double num = 0;
  if (napi_get_value_double(env, value, &num) != napi_ok) return false;
  if (!(num >= (double)min_val && num <= (double)max_val)) return false;
  int truncated = (int)num;
  if ((double)truncated != num) return false;
  *out = truncated;
  return true;
}

static bool set_prop_string(napi_env env, napi_value obj, const char *key, const char *val) {
  napi_value v = NULL;
  return napi_create_string_utf8(env, val, NAPI_AUTO_LENGTH, &v) == napi_ok &&
         napi_set_named_property(env, obj, key, v) == napi_ok;
}

static bool set_prop_nullable_string(napi_env env, napi_value obj, const char *key, const char *val) {
  napi_value v = NULL;
  if (val && val[0] != '\0') {
    if (napi_create_string_utf8(env, val, NAPI_AUTO_LENGTH, &v) != napi_ok) return false;
  } else {
    if (napi_get_null(env, &v) != napi_ok) return false;
  }
  return napi_set_named_property(env, obj, key, v) == napi_ok;
}

static bool set_prop_int32(napi_env env, napi_value obj, const char *key, int32_t val) {
  napi_value v = NULL;
  return napi_create_int32(env, val, &v) == napi_ok &&
         napi_set_named_property(env, obj, key, v) == napi_ok;
}

static bool set_prop_uint32(napi_env env, napi_value obj, const char *key, uint32_t val) {
  napi_value v = NULL;
  return napi_create_uint32(env, val, &v) == napi_ok &&
         napi_set_named_property(env, obj, key, v) == napi_ok;
}

static bool set_prop_bool(napi_env env, napi_value obj, const char *key, bool val) {
  napi_value v = NULL;
  return napi_get_boolean(env, val, &v) == napi_ok &&
         napi_set_named_property(env, obj, key, v) == napi_ok;
}

static bool set_prop_double(napi_env env, napi_value obj, const char *key, double val) {
  napi_value v = NULL;
  return napi_create_double(env, val, &v) == napi_ok &&
         napi_set_named_property(env, obj, key, v) == napi_ok;
}

// MARK: - clonefile(src, dst): Promise<void>

typedef struct CloneWork {
  Instance *instance;
  napi_async_work async_work;
  napi_deferred deferred;
  char *src;
  char *dst;
  int err;
} CloneWork;

static void clonefile_execute(napi_env env, void *data) {
  (void)env;
  CloneWork *work = data;
  if (clonefile(work->src, work->dst, CLONE_NOFOLLOW) != 0) {
    work->err = errno;
  }
}

static void clonefile_complete(napi_env env, napi_status status, void *data) {
  CloneWork *work = data;
  bool env_gone = aux_mu_end_async(work->instance);
  if (!env_gone && status == napi_ok) {
    if (work->err == 0) {
      napi_value undef = NULL;
      napi_get_undefined(env, &undef);
      napi_resolve_deferred(env, work->deferred, undef);
    } else {
      napi_value error = aux_mu_create_errno_error(env, "clonefile", work->err);
      if (error) napi_reject_deferred(env, work->deferred, error);
    }
  }
  napi_delete_async_work(env, work->async_work);
  free(work->src);
  free(work->dst);
  free(work);
}

napi_value aux_mu_clonefile(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  Instance *instance = NULL;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, (void **)&instance) != napi_ok || !instance)
    return aux_mu_throw_error(env, "Native utility callback unavailable");
  if (argc < 2) return aux_mu_throw_type_error(env, "clonefile(src, dst) requires src and dst strings");

  char *src = aux_mu_read_string(env, argv[0]);
  char *dst = aux_mu_read_string(env, argv[1]);
  if (!src || !dst || src[0] == '\0' || dst[0] == '\0') {
    free(src);
    free(dst);
    return aux_mu_throw_type_error(env, "clonefile(src, dst) requires non-empty strings without NUL");
  }

  if (!aux_mu_begin_async(instance)) {
    free(src);
    free(dst);
    return aux_mu_throw_error(env, "Native utility admission is closed");
  }

  CloneWork *work = calloc(1, sizeof *work);
  napi_value promise = NULL, resource_name = NULL;
  if (!work ||
      napi_create_promise(env, &work->deferred, &promise) != napi_ok ||
      napi_create_string_utf8(env, "aux_mu_clonefile", NAPI_AUTO_LENGTH, &resource_name) != napi_ok) {
    free(work);
    free(src);
    free(dst);
    aux_mu_end_async(instance);
    return aux_mu_throw_error(env, "Failed to allocate clonefile work");
  }

  work->instance = instance;
  work->src = src;
  work->dst = dst;

  if (napi_create_async_work(env, NULL, resource_name, clonefile_execute, clonefile_complete,
                             work, &work->async_work) != napi_ok ||
      napi_queue_async_work(env, work->async_work) != napi_ok) {
    if (work->async_work) napi_delete_async_work(env, work->async_work);
    free(work->src);
    free(work->dst);
    free(work);
    aux_mu_end_async(instance);
    return aux_mu_throw_error(env, "Failed to queue clonefile work");
  }
  return promise;
}

// MARK: - libproc helpers

static pid_t *list_user_pids(uid_t uid, int *out_count) {
  *out_count = 0;
  int bytes = proc_listpids(PROC_UID_ONLY, (uint32_t)uid, NULL, 0);
  if (bytes <= 0) return NULL;
  // Add headroom for processes spawned between size probe and copy.
  int capacity = (bytes / (int)sizeof(pid_t)) + 128;
  pid_t *pids = malloc((size_t)capacity * sizeof(pid_t));
  if (!pids) return NULL;
  int actual = proc_listpids(PROC_UID_ONLY, (uint32_t)uid, pids, capacity * (int)sizeof(pid_t));
  if (actual <= 0) {
    free(pids);
    return NULL;
  }
  *out_count = actual / (int)sizeof(pid_t);
  return pids;
}

static void copy_process_name(const struct proc_bsdinfo *bsd, char *out, size_t out_size) {
  const char *src = bsd->pbi_name[0] != '\0' ? bsd->pbi_name : bsd->pbi_comm;
  size_t max_len = bsd->pbi_name[0] != '\0' ? sizeof(bsd->pbi_name) : sizeof(bsd->pbi_comm);
  size_t len = strnlen(src, max_len);
  if (len >= out_size) len = out_size - 1;
  memcpy(out, src, len);
  out[len] = '\0';
}

static bool read_process_cwd(pid_t pid, char *out, size_t out_size) {
  struct proc_vnodepathinfo vpi;
  if (proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, 0, &vpi, (int)sizeof(vpi)) != (int)sizeof(vpi)) {
    out[0] = '\0';
    return false;
  }
  size_t len = strnlen(vpi.pvi_cdir.vip_path, sizeof(vpi.pvi_cdir.vip_path));
  if (len == 0) {
    out[0] = '\0';
    return false;
  }
  if (len >= out_size) len = out_size - 1;
  memcpy(out, vpi.pvi_cdir.vip_path, len);
  out[len] = '\0';
  return true;
}

// MARK: - processTable(): ProcessEntry[]

napi_value aux_mu_process_table(napi_env env, napi_callback_info info) {
  Instance *instance = NULL;
  if (napi_get_cb_info(env, info, NULL, NULL, NULL, (void **)&instance) != napi_ok || !instance)
    return aux_mu_throw_error(env, "Native utility callback unavailable");

  const char *refusal = NULL;
  if (!aux_mu_begin_sync(instance, &refusal)) return aux_mu_throw_error(env, refusal);

  int count = 0;
  uid_t self_uid = getuid();
  pid_t *pids = list_user_pids(self_uid, &count);

  napi_value array = NULL;
  if (napi_create_array(env, &array) != napi_ok) {
    free(pids);
    aux_mu_end_sync(instance);
    return NULL;
  }

  uint32_t out_index = 0;
  char name_buf[2 * MAXCOMLEN + 1];
  char cwd_buf[MAXPATHLEN];

  for (int i = 0; i < count; ++i) {
    pid_t pid = pids[i];
    if (pid <= 0) continue;
    struct proc_bsdinfo bsd;
    if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &bsd, (int)sizeof(bsd)) != (int)sizeof(bsd)) continue;
    if (bsd.pbi_uid != self_uid) continue;

    copy_process_name(&bsd, name_buf, sizeof(name_buf));
    bool has_cwd = read_process_cwd(pid, cwd_buf, sizeof(cwd_buf));

    napi_value entry = NULL;
    if (napi_create_object(env, &entry) != napi_ok ||
        !set_prop_int32(env, entry, "pid", (int32_t)bsd.pbi_pid) ||
        !set_prop_int32(env, entry, "ppid", (int32_t)bsd.pbi_ppid) ||
        !set_prop_int32(env, entry, "pgid", (int32_t)bsd.pbi_pgid) ||
        !set_prop_uint32(env, entry, "uid", (uint32_t)bsd.pbi_uid) ||
        !set_prop_string(env, entry, "command", name_buf) ||
        !set_prop_nullable_string(env, entry, "cwd", has_cwd ? cwd_buf : NULL) ||
        napi_set_element(env, array, out_index++, entry) != napi_ok) {
      free(pids);
      aux_mu_end_sync(instance);
      return NULL;
    }
  }

  free(pids);
  aux_mu_end_sync(instance);
  return array;
}

// MARK: - listListeners(): ListenerEntry[]

napi_value aux_mu_list_listeners(napi_env env, napi_callback_info info) {
  Instance *instance = NULL;
  if (napi_get_cb_info(env, info, NULL, NULL, NULL, (void **)&instance) != napi_ok || !instance)
    return aux_mu_throw_error(env, "Native utility callback unavailable");

  const char *refusal = NULL;
  if (!aux_mu_begin_sync(instance, &refusal)) return aux_mu_throw_error(env, refusal);

  int count = 0;
  uid_t self_uid = getuid();
  pid_t *pids = list_user_pids(self_uid, &count);

  napi_value array = NULL;
  if (napi_create_array(env, &array) != napi_ok) {
    free(pids);
    aux_mu_end_sync(instance);
    return NULL;
  }

  struct proc_fdinfo *fds = NULL;
  int fds_capacity_bytes = 0;
  uint32_t out_index = 0;
  char name_buf[2 * MAXCOMLEN + 1];
  char cwd_buf[MAXPATHLEN];
  char addr_buf[INET6_ADDRSTRLEN];
  char sock_buf[32];

  for (int i = 0; i < count; ++i) {
    pid_t pid = pids[i];
    if (pid <= 0) continue;

    int needed = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, NULL, 0);
    if (needed <= 0) continue;
    if (needed > fds_capacity_bytes) {
      int next_cap = needed + (int)(32 * sizeof(struct proc_fdinfo));
      struct proc_fdinfo *grown = realloc(fds, (size_t)next_cap);
      if (!grown) continue;
      fds = grown;
      fds_capacity_bytes = next_cap;
    }

    int actual = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, fds, fds_capacity_bytes);
    if (actual <= 0) continue;
    int fd_count = actual / (int)sizeof(struct proc_fdinfo);

    bool loaded_meta = false;
    bool has_cwd = false;

    for (int j = 0; j < fd_count; ++j) {
      if (fds[j].proc_fdtype != PROX_FDTYPE_SOCKET) continue;
      struct socket_fdinfo si;
      if (proc_pidfdinfo(pid, fds[j].proc_fd, PROC_PIDFDSOCKETINFO, &si, (int)sizeof(si)) != (int)sizeof(si))
        continue;
      if (si.psi.soi_kind != SOCKINFO_TCP) continue;
      if (si.psi.soi_proto.pri_tcp.tcpsi_state != TSI_S_LISTEN) continue;

      const struct in_sockinfo *ini = &si.psi.soi_proto.pri_tcp.tcpsi_ini;
      uint16_t port = (uint16_t)ntohs((uint16_t)ini->insi_lport);
      if (port == 0) continue;

      const char *family = NULL;
      bool ipv4_loopback = false;
      addr_buf[0] = '\0';

      if (si.psi.soi_family == AF_INET) {
        family = "ipv4";
        struct in_addr addr4 = ini->insi_laddr.ina_46.i46a_addr4;
        if (!inet_ntop(AF_INET, &addr4, addr_buf, sizeof(addr_buf))) continue;
        uint32_t host_ip = ntohl(addr4.s_addr);
        ipv4_loopback = (host_ip == INADDR_LOOPBACK || host_ip == INADDR_ANY);
      } else if (si.psi.soi_family == AF_INET6) {
        family = "ipv6";
        struct in6_addr addr6 = ini->insi_laddr.ina_6;
        if (!inet_ntop(AF_INET6, &addr6, addr_buf, sizeof(addr_buf))) continue;
        bool is_unspecified = IN6_IS_ADDR_UNSPECIFIED(&addr6);
        bool v6_only = (ini->insi_flags & AUX_IN6P_IPV6_V6ONLY) != 0;
        ipv4_loopback = is_unspecified && !v6_only;
      } else {
        continue;
      }

      if (!loaded_meta) {
        struct proc_bsdinfo bsd;
        if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &bsd, (int)sizeof(bsd)) != (int)sizeof(bsd) ||
            bsd.pbi_uid != self_uid) {
          break;
        }
        copy_process_name(&bsd, name_buf, sizeof(name_buf));
        has_cwd = read_process_cwd(pid, cwd_buf, sizeof(cwd_buf));
        loaded_meta = true;
      }

      snprintf(sock_buf, sizeof(sock_buf), "0x%llx", (unsigned long long)si.psi.soi_so);

      napi_value entry = NULL;
      if (napi_create_object(env, &entry) != napi_ok ||
          !set_prop_int32(env, entry, "pid", (int32_t)pid) ||
          !set_prop_string(env, entry, "command", name_buf) ||
          !set_prop_uint32(env, entry, "port", (uint32_t)port) ||
          !set_prop_string(env, entry, "address", addr_buf) ||
          !set_prop_string(env, entry, "family", family) ||
          !set_prop_bool(env, entry, "ipv4Loopback", ipv4_loopback) ||
          !set_prop_string(env, entry, "socket", sock_buf) ||
          !set_prop_nullable_string(env, entry, "cwd", has_cwd ? cwd_buf : NULL) ||
          napi_set_element(env, array, out_index++, entry) != napi_ok) {
        free(fds);
        free(pids);
        aux_mu_end_sync(instance);
        return NULL;
      }
    }
  }

  free(fds);
  free(pids);
  aux_mu_end_sync(instance);
  return array;
}

// MARK: - openpty(cols?, rows?) and resizePty(fd, cols, rows)

napi_value aux_mu_openpty(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  Instance *instance = NULL;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, (void **)&instance) != napi_ok || !instance)
    return aux_mu_throw_error(env, "Native utility callback unavailable");

  int cols = 80, rows = 24;
  if (argc >= 1) {
    napi_valuetype type = napi_undefined;
    napi_typeof(env, argv[0], &type);
    if (type != napi_undefined && !read_int_in_range(env, argv[0], 1, 65535, &cols))
      return aux_mu_throw_type_error(env, "openpty cols must be an integer between 1 and 65535");
  }
  if (argc >= 2) {
    napi_valuetype type = napi_undefined;
    napi_typeof(env, argv[1], &type);
    if (type != napi_undefined && !read_int_in_range(env, argv[1], 1, 65535, &rows))
      return aux_mu_throw_type_error(env, "openpty rows must be an integer between 1 and 65535");
  }

  const char *refusal = NULL;
  if (!aux_mu_begin_sync(instance, &refusal)) return aux_mu_throw_error(env, refusal);

  int master_fd = -1, slave_fd = -1;
  char tty_name[PATH_MAX];
  tty_name[0] = '\0';
  struct winsize ws;
  memset(&ws, 0, sizeof(ws));
  ws.ws_col = (unsigned short)cols;
  ws.ws_row = (unsigned short)rows;

  int rc = openpty(&master_fd, &slave_fd, tty_name, NULL, &ws);
  int err = rc == 0 ? 0 : errno;
  if (rc == 0) {
    if (fcntl(master_fd, F_SETFD, FD_CLOEXEC) != 0 || fcntl(slave_fd, F_SETFD, FD_CLOEXEC) != 0) {
      err = errno;
      close(master_fd);
      close(slave_fd);
      rc = -1;
    }
  }
  aux_mu_end_sync(instance);

  if (rc != 0) return aux_mu_throw_errno_error(env, "openpty", err);

  napi_value result = NULL;
  if (napi_create_object(env, &result) != napi_ok ||
      !set_prop_int32(env, result, "masterFd", master_fd) ||
      !set_prop_int32(env, result, "slaveFd", slave_fd) ||
      !set_prop_string(env, result, "ttyName", tty_name)) {
    close(master_fd);
    close(slave_fd);
    return NULL;
  }
  return result;
}

napi_value aux_mu_resize_pty(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  Instance *instance = NULL;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, (void **)&instance) != napi_ok || !instance)
    return aux_mu_throw_error(env, "Native utility callback unavailable");

  int fd = -1, cols = 0, rows = 0;
  if (argc < 3 ||
      !read_int_in_range(env, argv[0], 0, INT_MAX, &fd) ||
      !read_int_in_range(env, argv[1], 1, 65535, &cols) ||
      !read_int_in_range(env, argv[2], 1, 65535, &rows)) {
    return aux_mu_throw_type_error(env, "resizePty(fd, cols, rows) requires fd >= 0 and integer dimensions 1..65535");
  }

  const char *refusal = NULL;
  if (!aux_mu_begin_sync(instance, &refusal)) return aux_mu_throw_error(env, refusal);

  struct winsize ws;
  memset(&ws, 0, sizeof(ws));
  ws.ws_col = (unsigned short)cols;
  ws.ws_row = (unsigned short)rows;

  int rc = 0;
  do {
    rc = ioctl(fd, TIOCSWINSZ, &ws);
  } while (rc != 0 && errno == EINTR);
  int err = rc == 0 ? 0 : errno;
  aux_mu_end_sync(instance);

  if (rc != 0) return aux_mu_throw_errno_error(env, "resizePty", err);

  napi_value undef = NULL;
  napi_get_undefined(env, &undef);
  return undef;
}

// MARK: - mdQuery(query, limit?, signalOrOptions?): Promise<SpotlightResult[]>

typedef struct SpotlightRow {
  char *path;
  char *display_name;
  char *content_type;
  bool has_modified_ms;
  double modified_ms;
} SpotlightRow;

typedef struct MDQueryWork {
  Instance *instance;
  MDQueryCancelHandle *handle;
  napi_async_work async_work;
  napi_deferred deferred;
  napi_ref signal_ref;
  napi_ref abort_listener_ref;
  char *query_text;
  int limit;
  SpotlightRow *rows;
  size_t row_count;
  bool aborted;
  bool failed;
  char error_message[256];
} MDQueryWork;

typedef struct MDQueryWaitCtx {
  dispatch_semaphore_t done_sem;
  _Atomic bool finished;
} MDQueryWaitCtx;

static void mdquery_noop_drain(void *ctx) { (void)ctx; }

static void mdquery_finish_callback(CFNotificationCenterRef center, void *observer,
                                    CFNotificationName name, const void *object,
                                    CFDictionaryRef user_info) {
  (void)center;
  (void)name;
  (void)object;
  (void)user_info;
  MDQueryWaitCtx *ctx = observer;
  atomic_store_explicit(&ctx->finished, true, memory_order_release);
  dispatch_semaphore_signal(ctx->done_sem);
}

static napi_value create_abort_error(napi_env env) {
  napi_value code = NULL, msg = NULL, err = NULL, name = NULL;
  napi_create_string_utf8(env, "ABORT_ERR", NAPI_AUTO_LENGTH, &code);
  napi_create_string_utf8(env, "The Spotlight query was aborted", NAPI_AUTO_LENGTH, &msg);
  if (napi_create_error(env, code, msg, &err) != napi_ok || !err) return NULL;
  if (napi_create_string_utf8(env, "AbortError", NAPI_AUTO_LENGTH, &name) == napi_ok && name) {
    napi_set_named_property(env, err, "name", name);
  }
  return err;
}

static napi_value mdquery_on_abort(napi_env env, napi_callback_info info) {
  MDQueryCancelHandle *handle = NULL;
  if (napi_get_cb_info(env, info, NULL, NULL, NULL, (void **)&handle) == napi_ok && handle) {
    aux_mu_mdquery_handle_cancel(handle, env);
  }
  napi_value undef = NULL;
  napi_get_undefined(env, &undef);
  return undef;
}

static void mdquery_on_abort_finalize(napi_env env, void *finalize_data, void *finalize_hint) {
  (void)env;
  (void)finalize_hint;
  MDQueryCancelHandle *handle = finalize_data;
  if (handle) aux_mu_mdquery_handle_release(handle);
}

static void detach_abort_listener(napi_env env, MDQueryWork *work) {
  if (work->signal_ref && work->abort_listener_ref) {
    napi_value signal = NULL, listener = NULL, remove_fn = NULL, event_name = NULL;
    if (napi_get_reference_value(env, work->signal_ref, &signal) == napi_ok && signal &&
        napi_get_reference_value(env, work->abort_listener_ref, &listener) == napi_ok && listener &&
        napi_get_named_property(env, signal, "removeEventListener", &remove_fn) == napi_ok && remove_fn) {
      napi_valuetype fn_type = napi_undefined;
      if (napi_typeof(env, remove_fn, &fn_type) == napi_ok && fn_type == napi_function &&
          napi_create_string_utf8(env, "abort", NAPI_AUTO_LENGTH, &event_name) == napi_ok) {
        napi_value args[2] = {event_name, listener};
        napi_call_function(env, signal, remove_fn, 2, args, NULL);
        // Clear any exception from a user-supplied signal object during cleanup.
        bool pending = false;
        if (napi_is_exception_pending(env, &pending) == napi_ok && pending) {
          napi_value ignored = NULL;
          napi_get_and_clear_last_exception(env, &ignored);
        }
      }
    }
  }
  if (work->abort_listener_ref) {
    napi_delete_reference(env, work->abort_listener_ref);
    work->abort_listener_ref = NULL;
  }
  if (work->signal_ref) {
    napi_delete_reference(env, work->signal_ref);
    work->signal_ref = NULL;
  }
}

static char *cfstring_to_utf8(CFStringRef value) {
  if (!value || CFGetTypeID(value) != CFStringGetTypeID()) return NULL;
  CFIndex length = CFStringGetLength(value);
  CFIndex max_size = CFStringGetMaximumSizeForEncoding(length, kCFStringEncodingUTF8) + 1;
  if (max_size <= 0 || max_size > 1024 * 1024) return NULL;
  char *buf = malloc((size_t)max_size);
  if (!buf) return NULL;
  if (!CFStringGetCString(value, buf, max_size, kCFStringEncodingUTF8)) {
    free(buf);
    return NULL;
  }
  return buf;
}

// Escapes Spotlight predicate metacharacters (`\`, `"`, `'`, `*`, `?`) so any
// user search string produces a valid, safe filename substring predicate.
static char *build_spotlight_predicate(const char *trimmed) {
  size_t len = strlen(trimmed);
  size_t escaped_cap = len * 2 + 1;
  char *escaped = malloc(escaped_cap);
  if (!escaped) return NULL;
  size_t out = 0;
  for (size_t i = 0; i < len; ++i) {
    char c = trimmed[i];
    if (c == '\\' || c == '"' || c == '\'' || c == '*' || c == '?') escaped[out++] = '\\';
    escaped[out++] = c;
  }
  escaped[out] = '\0';

  const char *fmt = "(kMDItemFSName == \"*%s*\"cd || kMDItemDisplayName == \"*%s*\"cd)";
  size_t pred_cap = strlen(fmt) + out * 2 + 1;
  char *predicate = malloc(pred_cap);
  if (predicate) snprintf(predicate, pred_cap, fmt, escaped, escaped);
  free(escaped);
  return predicate;
}

static void mdquery_execute(napi_env env, void *data) {
  (void)env;
  MDQueryWork *work = data;

  if (!aux_mu_mdquery_handle_begin_execute(work->handle)) {
    work->aborted = true;
    return;
  }

  char *predicate = build_spotlight_predicate(work->query_text);
  if (!predicate) {
    work->failed = true;
    snprintf(work->error_message, sizeof(work->error_message), "Out of memory building Spotlight query");
    return;
  }

  CFStringRef pred_cf = CFStringCreateWithCString(kCFAllocatorDefault, predicate, kCFStringEncodingUTF8);
  free(predicate);
  if (!pred_cf) {
    work->failed = true;
    snprintf(work->error_message, sizeof(work->error_message), "Invalid UTF-8 Spotlight query");
    return;
  }

  const void *attr_keys[4] = {
      kMDItemPath,
      kMDItemDisplayName,
      kMDItemContentType,
      kMDItemFSContentChangeDate,
  };
  CFArrayRef attrs = CFArrayCreate(kCFAllocatorDefault, attr_keys, 4, &kCFTypeArrayCallBacks);
  MDQueryRef query = MDQueryCreate(kCFAllocatorDefault, pred_cf, attrs, NULL);
  CFRelease(pred_cf);
  if (attrs) CFRelease(attrs);

  if (!query) {
    work->failed = true;
    snprintf(work->error_message, sizeof(work->error_message), "Spotlight query could not be created");
    return;
  }

  MDQuerySetMaxCount(query, (CFIndex)work->limit);

  dispatch_queue_t queue = dispatch_queue_create("dev.aux.mu.mdquery", DISPATCH_QUEUE_SERIAL);
  dispatch_semaphore_t done_sem = dispatch_semaphore_create(0);
  if (!queue || !done_sem) {
    if (queue) dispatch_release(queue);
    if (done_sem) dispatch_release(done_sem);
    CFRelease(query);
    work->failed = true;
    snprintf(work->error_message, sizeof(work->error_message), "Out of memory initializing Spotlight queue");
    return;
  }

  MDQueryWaitCtx wait_ctx;
  wait_ctx.done_sem = done_sem;
  atomic_init(&wait_ctx.finished, false);
  CFNotificationCenterRef center = CFNotificationCenterGetLocalCenter();
  CFNotificationCenterAddObserver(center, &wait_ctx, mdquery_finish_callback,
                                  kMDQueryDidFinishNotification, query,
                                  CFNotificationSuspensionBehaviorDeliverImmediately);
  MDQuerySetDispatchQueue(query, queue);

  if (!aux_mu_mdquery_handle_attach_waiter(work->handle, done_sem)) {
    CFNotificationCenterRemoveObserver(center, &wait_ctx, kMDQueryDidFinishNotification, query);
    MDQuerySetDispatchQueue(query, NULL);
    dispatch_sync_f(queue, NULL, mdquery_noop_drain);
    dispatch_release(queue);
    dispatch_release(done_sem);
    CFRelease(query);
    work->aborted = true;
    return;
  }

  Boolean ok = MDQueryExecute(query, 0);
  if (ok) {
    dispatch_semaphore_wait(done_sem, DISPATCH_TIME_FOREVER);
  }

  bool cancelled = aux_mu_mdquery_handle_detach_waiter(work->handle);
  MDQueryStop(query);
  CFNotificationCenterRemoveObserver(center, &wait_ctx, kMDQueryDidFinishNotification, query);
  MDQuerySetDispatchQueue(query, NULL);
  dispatch_sync_f(queue, NULL, mdquery_noop_drain);
  dispatch_release(queue);
  dispatch_release(done_sem);

  if (cancelled) {
    CFRelease(query);
    work->aborted = true;
    return;
  }

  if (!ok || !atomic_load_explicit(&wait_ctx.finished, memory_order_acquire)) {
    CFRelease(query);
    work->failed = true;
    snprintf(work->error_message, sizeof(work->error_message), "Spotlight search is unavailable");
    return;
  }

  MDQueryDisableUpdates(query);
  CFIndex total = MDQueryGetResultCount(query);
  if (total > (CFIndex)work->limit) total = (CFIndex)work->limit;
  if (total > 0) {
    work->rows = calloc((size_t)total, sizeof(SpotlightRow));
    if (!work->rows) {
      MDQueryEnableUpdates(query);
      CFRelease(query);
      work->failed = true;
      snprintf(work->error_message, sizeof(work->error_message), "Out of memory reading Spotlight results");
      return;
    }
    for (CFIndex i = 0; i < total; ++i) {
      if (aux_mu_mdquery_handle_is_cancelled(work->handle)) {
        work->aborted = true;
        break;
      }
      MDItemRef item = (MDItemRef)MDQueryGetResultAtIndex(query, i);
      if (!item) continue;

      CFTypeRef path_ref = MDItemCopyAttribute(item, kMDItemPath);
      char *item_path = cfstring_to_utf8((CFStringRef)path_ref);
      if (path_ref) CFRelease(path_ref);
      if (!item_path || item_path[0] != '/') {
        free(item_path);
        continue;
      }

      SpotlightRow *row = &work->rows[work->row_count++];
      row->path = item_path;

      CFTypeRef display_ref = MDItemCopyAttribute(item, kMDItemDisplayName);
      row->display_name = cfstring_to_utf8((CFStringRef)display_ref);
      if (display_ref) CFRelease(display_ref);

      CFTypeRef type_ref = MDItemCopyAttribute(item, kMDItemContentType);
      row->content_type = cfstring_to_utf8((CFStringRef)type_ref);
      if (type_ref) CFRelease(type_ref);

      CFTypeRef date_ref = MDItemCopyAttribute(item, kMDItemFSContentChangeDate);
      if (date_ref && CFGetTypeID(date_ref) == CFDateGetTypeID()) {
        CFAbsoluteTime abs_time = CFDateGetAbsoluteTime((CFDateRef)date_ref);
        row->modified_ms = (abs_time + kCFAbsoluteTimeIntervalSince1970) * 1000.0;
        row->has_modified_ms = true;
      }
      if (date_ref) CFRelease(date_ref);
    }
  }
  MDQueryEnableUpdates(query);
  CFRelease(query);
}

static void mdquery_free_rows(SpotlightRow *rows, size_t count) {
  for (size_t i = 0; i < count; ++i) {
    free(rows[i].path);
    free(rows[i].display_name);
    free(rows[i].content_type);
  }
  free(rows);
}

static void mdquery_complete(napi_env env, napi_status status, void *data) {
  MDQueryWork *work = data;
  bool was_aborted = work->aborted || status == napi_cancelled || aux_mu_mdquery_handle_is_cancelled(work->handle);
  if (work->handle) {
    aux_mu_mdquery_handle_finish_and_release(work->handle);
    work->handle = NULL;
  }
  bool env_gone = aux_mu_end_async(work->instance);
  if (!env_gone) {
    detach_abort_listener(env, work);
    if (was_aborted) {
      napi_value err = create_abort_error(env);
      if (err) napi_reject_deferred(env, work->deferred, err);
    } else if (status == napi_ok) {
      if (work->failed) {
        napi_value msg = NULL, err = NULL;
        napi_create_string_utf8(env, work->error_message, NAPI_AUTO_LENGTH, &msg);
        napi_create_error(env, NULL, msg, &err);
        if (err) napi_reject_deferred(env, work->deferred, err);
      } else {
        napi_value array = NULL;
        bool ok = napi_create_array_with_length(env, work->row_count, &array) == napi_ok;
        for (size_t i = 0; ok && i < work->row_count; ++i) {
          const SpotlightRow *row = &work->rows[i];
          napi_value obj = NULL;
          ok = napi_create_object(env, &obj) == napi_ok &&
               set_prop_string(env, obj, "path", row->path) &&
               (!row->display_name || set_prop_string(env, obj, "displayName", row->display_name)) &&
               (!row->content_type || set_prop_string(env, obj, "contentType", row->content_type)) &&
               (!row->has_modified_ms || set_prop_double(env, obj, "modifiedMs", row->modified_ms)) &&
               napi_set_element(env, array, (uint32_t)i, obj) == napi_ok;
        }
        if (ok) {
          napi_resolve_deferred(env, work->deferred, array);
        } else {
          napi_value msg = NULL, err = NULL;
          napi_create_string_utf8(env, "Failed to serialize Spotlight results", NAPI_AUTO_LENGTH, &msg);
          napi_create_error(env, NULL, msg, &err);
          if (err) napi_reject_deferred(env, work->deferred, err);
        }
      }
    }
  } else {
    if (work->abort_listener_ref) {
      napi_delete_reference(env, work->abort_listener_ref);
      work->abort_listener_ref = NULL;
    }
    if (work->signal_ref) {
      napi_delete_reference(env, work->signal_ref);
      work->signal_ref = NULL;
    }
  }
  napi_delete_async_work(env, work->async_work);
  mdquery_free_rows(work->rows, work->row_count);
  free(work->query_text);
  free(work);
}

// Extracts an optional AbortSignal passed either directly as arg or as `{ signal }`.
// Returns false on invalid argument type (caller throws TypeError).
static bool extract_abort_signal(napi_env env, napi_value arg, napi_value *out_signal, bool *out_aborted) {
  *out_signal = NULL;
  *out_aborted = false;
  napi_valuetype type = napi_undefined;
  if (napi_typeof(env, arg, &type) != napi_ok) return false;
  if (type == napi_undefined || type == napi_null) return true;
  if (type != napi_object) return false;

  napi_value candidate = arg;
  bool has_signal_prop = false;
  if (napi_has_named_property(env, arg, "signal", &has_signal_prop) == napi_ok && has_signal_prop) {
    napi_value prop = NULL;
    if (napi_get_named_property(env, arg, "signal", &prop) != napi_ok) return false;
    napi_valuetype prop_type = napi_undefined;
    if (napi_typeof(env, prop, &prop_type) != napi_ok) return false;
    if (prop_type == napi_undefined || prop_type == napi_null) return true;
    if (prop_type != napi_object) return false;
    candidate = prop;
  }

  napi_value aborted_val = NULL, add_fn = NULL;
  napi_valuetype aborted_type = napi_undefined, add_type = napi_undefined;
  if (napi_get_named_property(env, candidate, "aborted", &aborted_val) != napi_ok ||
      napi_typeof(env, aborted_val, &aborted_type) != napi_ok || aborted_type != napi_boolean ||
      napi_get_named_property(env, candidate, "addEventListener", &add_fn) != napi_ok ||
      napi_typeof(env, add_fn, &add_type) != napi_ok || add_type != napi_function) {
    return false;
  }
  bool aborted = false;
  if (napi_get_value_bool(env, aborted_val, &aborted) != napi_ok) return false;
  *out_signal = candidate;
  *out_aborted = aborted;
  return true;
}

napi_value aux_mu_md_query(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  Instance *instance = NULL;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, (void **)&instance) != napi_ok || !instance)
    return aux_mu_throw_error(env, "Native utility callback unavailable");
  if (argc < 1) return aux_mu_throw_type_error(env, "mdQuery(query, limit?, signal?) requires a query string");

  char *raw_query = aux_mu_read_string(env, argv[0]);
  if (!raw_query) return aux_mu_throw_type_error(env, "mdQuery query must be a string without NUL");

  int limit = 256;
  if (argc >= 2) {
    napi_valuetype type = napi_undefined;
    napi_typeof(env, argv[1], &type);
    if (type != napi_undefined) {
      if (!read_int_in_range(env, argv[1], 1, INT_MAX, &limit)) {
        free(raw_query);
        return aux_mu_throw_type_error(env, "mdQuery limit must be a positive integer");
      }
      if (limit > 4096) limit = 4096;
    }
  }

  napi_value signal = NULL;
  bool already_aborted = false;
  if (argc >= 3 && !extract_abort_signal(env, argv[2], &signal, &already_aborted)) {
    free(raw_query);
    return aux_mu_throw_type_error(env, "mdQuery signal must be an AbortSignal or { signal }");
  }

  if (already_aborted) {
    free(raw_query);
    const char *refusal = NULL;
    if (!aux_mu_begin_sync(instance, &refusal)) return aux_mu_throw_error(env, refusal);
    aux_mu_end_sync(instance);
    napi_deferred deferred = NULL;
    napi_value promise = NULL, err = create_abort_error(env);
    if (napi_create_promise(env, &deferred, &promise) != napi_ok || !err) return NULL;
    napi_reject_deferred(env, deferred, err);
    return promise;
  }

  const char *start = raw_query;
  while (*start && isspace((unsigned char)*start)) ++start;
  size_t len = strlen(start);
  while (len > 0 && isspace((unsigned char)start[len - 1])) --len;

  if (len == 0) {
    free(raw_query);
    const char *refusal = NULL;
    if (!aux_mu_begin_sync(instance, &refusal)) return aux_mu_throw_error(env, refusal);
    aux_mu_end_sync(instance);
    napi_deferred deferred = NULL;
    napi_value promise = NULL, empty = NULL;
    if (napi_create_promise(env, &deferred, &promise) != napi_ok ||
        napi_create_array_with_length(env, 0, &empty) != napi_ok) {
      return NULL;
    }
    napi_resolve_deferred(env, deferred, empty);
    return promise;
  }

  char *trimmed = strndup(start, len);
  free(raw_query);
  if (!trimmed) return aux_mu_throw_error(env, "Out of memory copying Spotlight query");

  if (!aux_mu_begin_async(instance)) {
    free(trimmed);
    return aux_mu_throw_error(env, "Native utility admission is closed");
  }

  MDQueryWork *work = calloc(1, sizeof *work);
  MDQueryCancelHandle *handle = aux_mu_mdquery_handle_create(instance, signal ? 2 : 1);
  napi_value promise = NULL, resource_name = NULL;
  if (!work || !handle ||
      napi_create_promise(env, &work->deferred, &promise) != napi_ok ||
      napi_create_string_utf8(env, "aux_mu_md_query", NAPI_AUTO_LENGTH, &resource_name) != napi_ok) {
    if (handle) {
      aux_mu_mdquery_handle_finish_and_release(handle);
      if (signal) aux_mu_mdquery_handle_release(handle);
    }
    free(work);
    free(trimmed);
    aux_mu_end_async(instance);
    return aux_mu_throw_error(env, "Failed to allocate mdQuery work");
  }

  work->instance = instance;
  work->handle = handle;
  work->query_text = trimmed;
  work->limit = limit;

  if (napi_create_async_work(env, NULL, resource_name, mdquery_execute, mdquery_complete,
                             work, &work->async_work) != napi_ok) {
    aux_mu_mdquery_handle_finish_and_release(handle);
    if (signal) aux_mu_mdquery_handle_release(handle);
    free(work->query_text);
    free(work);
    aux_mu_end_async(instance);
    return aux_mu_throw_error(env, "Failed to create mdQuery work");
  }
  aux_mu_mdquery_handle_set_work(handle, work->async_work);

  if (signal) {
    napi_value listener = NULL, add_fn = NULL, event_name = NULL, opts = NULL;
    bool finalizer_added = false;
    bool attached =
        napi_create_function(env, "onAbort", NAPI_AUTO_LENGTH, mdquery_on_abort, handle, &listener) == napi_ok &&
        (finalizer_added =
             (napi_add_finalizer(env, listener, handle, mdquery_on_abort_finalize, NULL, NULL) == napi_ok)) &&
        napi_create_reference(env, signal, 1, &work->signal_ref) == napi_ok &&
        napi_create_reference(env, listener, 1, &work->abort_listener_ref) == napi_ok &&
        napi_get_named_property(env, signal, "addEventListener", &add_fn) == napi_ok &&
        napi_create_string_utf8(env, "abort", NAPI_AUTO_LENGTH, &event_name) == napi_ok &&
        napi_create_object(env, &opts) == napi_ok && set_prop_bool(env, opts, "once", true);
    if (attached) {
      napi_value args[3] = {event_name, listener, opts};
      attached = napi_call_function(env, signal, add_fn, 3, args, NULL) == napi_ok;
    }
    if (!attached) {
      detach_abort_listener(env, work);
      aux_mu_mdquery_handle_finish_and_release(handle);
      if (!finalizer_added) aux_mu_mdquery_handle_release(handle);
      napi_delete_async_work(env, work->async_work);
      free(work->query_text);
      free(work);
      aux_mu_end_async(instance);
      return aux_mu_throw_error(env, "Failed to attach AbortSignal to mdQuery");
    }
  }

  if (napi_queue_async_work(env, work->async_work) != napi_ok) {
    detach_abort_listener(env, work);
    aux_mu_mdquery_handle_finish_and_release(handle);
    napi_delete_async_work(env, work->async_work);
    free(work->query_text);
    free(work);
    aux_mu_end_async(instance);
    return aux_mu_throw_error(env, "Failed to queue mdQuery work");
  }
  return promise;
}

// MARK: - fileIcons(paths, size?): Promise<(string | null)[]>

typedef struct FileIconsWork {
  Instance *instance;
  void *owner;
  napi_async_work async_work;
  napi_deferred deferred;
  char **paths;
  char **icons;
  size_t count;
  int size;
} FileIconsWork;

static void fileicons_execute(napi_env env, void *data) {
  (void)env;
  FileIconsWork *work = data;
  for (size_t i = 0; i < work->count; ++i) {
    work->icons[i] = aux_mu_file_icon_base64(work->owner, work->paths[i], (int32_t)work->size);
  }
}

static void fileicons_free(FileIconsWork *work) {
  if (!work) return;
  for (size_t i = 0; i < work->count; ++i) {
    free(work->paths ? work->paths[i] : NULL);
    free(work->icons ? work->icons[i] : NULL);
  }
  free(work->paths);
  free(work->icons);
  free(work);
}

static void fileicons_complete(napi_env env, napi_status status, void *data) {
  FileIconsWork *work = data;
  bool env_gone = aux_mu_end_async(work->instance);
  if (!env_gone && status == napi_ok) {
    napi_value array = NULL;
    bool ok = napi_create_array_with_length(env, work->count, &array) == napi_ok;
    for (size_t i = 0; ok && i < work->count; ++i) {
      napi_value item = NULL;
      if (work->icons[i]) {
        ok = napi_create_string_utf8(env, work->icons[i], NAPI_AUTO_LENGTH, &item) == napi_ok;
      } else {
        ok = napi_get_null(env, &item) == napi_ok;
      }
      if (ok) ok = napi_set_element(env, array, (uint32_t)i, item) == napi_ok;
    }
    if (ok) {
      napi_resolve_deferred(env, work->deferred, array);
    } else {
      napi_value msg = NULL, err = NULL;
      napi_create_string_utf8(env, "Failed to serialize file icons", NAPI_AUTO_LENGTH, &msg);
      napi_create_error(env, NULL, msg, &err);
      if (err) napi_reject_deferred(env, work->deferred, err);
    }
  }
  napi_delete_async_work(env, work->async_work);
  fileicons_free(work);
}

napi_value aux_mu_file_icons(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  Instance *instance = NULL;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, (void **)&instance) != napi_ok || !instance)
    return aux_mu_throw_error(env, "Native utility callback unavailable");
  if (argc < 1) return aux_mu_throw_type_error(env, "fileIcons(paths, size?) requires an array of path strings");

  bool is_array = false;
  if (napi_is_array(env, argv[0], &is_array) != napi_ok || !is_array)
    return aux_mu_throw_type_error(env, "fileIcons paths must be an array of strings");

  int size = 64;
  if (argc >= 2) {
    napi_valuetype type = napi_undefined;
    napi_typeof(env, argv[1], &type);
    if (type != napi_undefined && !read_int_in_range(env, argv[1], 16, 512, &size))
      return aux_mu_throw_type_error(env, "fileIcons size must be an integer between 16 and 512");
  }

  uint32_t length = 0;
  if (napi_get_array_length(env, argv[0], &length) != napi_ok)
    return aux_mu_throw_error(env, "Failed to read fileIcons paths length");

  if (length == 0) {
    const char *refusal = NULL;
    if (!aux_mu_begin_sync(instance, &refusal)) return aux_mu_throw_error(env, refusal);
    aux_mu_end_sync(instance);
    napi_deferred deferred = NULL;
    napi_value promise = NULL, empty = NULL;
    if (napi_create_promise(env, &deferred, &promise) != napi_ok ||
        napi_create_array_with_length(env, 0, &empty) != napi_ok) {
      return NULL;
    }
    napi_resolve_deferred(env, deferred, empty);
    return promise;
  }

  char **paths = calloc(length, sizeof(char *));
  char **icons = calloc(length, sizeof(char *));
  if (!paths || !icons) {
    free(paths);
    free(icons);
    return aux_mu_throw_error(env, "Out of memory allocating fileIcons batch");
  }

  for (uint32_t i = 0; i < length; ++i) {
    napi_value elem = NULL;
    if (napi_get_element(env, argv[0], i, &elem) != napi_ok || !(paths[i] = aux_mu_read_string(env, elem))) {
      for (uint32_t j = 0; j < i; ++j) free(paths[j]);
      free(paths);
      free(icons);
      return aux_mu_throw_type_error(env, "fileIcons paths must contain only strings without NUL");
    }
  }

  void *owner = NULL;
  if (!aux_mu_begin_async_with_owner(instance, &owner)) {
    for (uint32_t i = 0; i < length; ++i) free(paths[i]);
    free(paths);
    free(icons);
    return aux_mu_throw_error(env, "Native utility admission is closed");
  }

  FileIconsWork *work = calloc(1, sizeof *work);
  napi_value promise = NULL, resource_name = NULL;
  if (!work ||
      napi_create_promise(env, &work->deferred, &promise) != napi_ok ||
      napi_create_string_utf8(env, "aux_mu_file_icons", NAPI_AUTO_LENGTH, &resource_name) != napi_ok) {
    free(work);
    for (uint32_t i = 0; i < length; ++i) free(paths[i]);
    free(paths);
    free(icons);
    aux_mu_end_async(instance);
    return aux_mu_throw_error(env, "Failed to allocate fileIcons work");
  }

  work->instance = instance;
  work->owner = owner;
  work->paths = paths;
  work->icons = icons;
  work->count = length;
  work->size = size;

  if (napi_create_async_work(env, NULL, resource_name, fileicons_execute, fileicons_complete,
                             work, &work->async_work) != napi_ok ||
      napi_queue_async_work(env, work->async_work) != napi_ok) {
    if (work->async_work) napi_delete_async_work(env, work->async_work);
    fileicons_free(work);
    aux_mu_end_async(instance);
    return aux_mu_throw_error(env, "Failed to queue fileIcons work");
  }
  return promise;
}
