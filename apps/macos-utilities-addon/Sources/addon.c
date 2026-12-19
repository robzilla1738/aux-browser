// Node-API surface of aux-macos-utilities.node: run(command, input) -> JSON text,
// native macOS performance bindings (clonefile, processTable, listListeners,
// openpty, resizePty, mdQuery, fileIcons, watchFs), and the native shutdown ABI looked up with dlsym.
// Contract: docs/spec/native/macos-utilities.md.
#include "addon_internal.h"

#include <dlfcn.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

// Swift side (Owner.swift).
void *aux_mu_create(void);
char *aux_mu_run(void *owner, const char *command, const char *input);
bool aux_mu_close(void *owner);
void aux_mu_release(void *owner);

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static Instance *instances;
static bool process_closed;
static pid_t image_process;

// A forked child inherits the loaded image but none of its custody.
__attribute__((constructor)) static void remember_process(void) { image_process = getpid(); }

// Lock held. Closes the instance for good, cancels active Spotlight queries,
// and releases its owner once nothing is in flight.
static bool close_locked(Instance *instance) {
  instance->closed = true;
  for (MDQueryCancelHandle *node = instance->active_queries; node; node = node->next) {
    node->cancelled = true;
    if (node->done_sem) dispatch_semaphore_signal(node->done_sem);
  }
  if (!instance->owner) return instance->async_in_flight == 0;
  if (!aux_mu_close(instance->owner) || instance->busy || instance->async_in_flight > 0) return false;
  aux_mu_release(instance->owner);
  instance->owner = NULL;
  return true;
}

// Lock held. Frees the instance once its Environment is gone, its owner is released,
// and no async workers remain in flight.
static void forget_if_done_locked(Instance *instance) {
  if (instance->owner || instance->busy || instance->async_in_flight > 0 || !instance->environment_gone) return;
  for (Instance **link = &instances; *link; link = &(*link)->next) {
    if (*link == instance) {
      *link = instance->next;
      break;
    }
  }
  free(instance);
}

// Lock held. Appends retained references to all active watchers on `instance` into `out_list`
// so callers can stop them after dropping `lock`.
static void collect_watchers_locked(Instance *instance, FsWatcher ***out_list, size_t *out_count, size_t *out_cap) {
  for (FsWatcher *w = instance->active_watchers; w; w = aux_mu_fswatcher_next(w)) {
    if (*out_count == *out_cap) {
      size_t next_cap = *out_cap ? (*out_cap * 2) : 8;
      FsWatcher **grown = realloc(*out_list, next_cap * sizeof(FsWatcher *));
      if (!grown) break;
      *out_list = grown;
      *out_cap = next_cap;
    }
    aux_mu_fswatcher_retain(w);
    (*out_list)[(*out_count)++] = w;
  }
}

static void stop_collected_watchers(FsWatcher **list, size_t count) {
  for (size_t i = 0; i < count; ++i) {
    aux_mu_fswatcher_stop(list[i]);
    aux_mu_fswatcher_release(list[i]);
  }
  free(list);
}

// 0 drained, 1 still pending, -1 called from a forked child. Closure is permanent: later
// Environments cannot attach and existing ones refuse new calls.
int32_t AuxMacUtilityCloseAdmissionAndDrain(void) {
  if (getpid() != image_process) return -1;
  int32_t result = 0;
  FsWatcher **to_stop = NULL;
  size_t stop_count = 0, stop_cap = 0;
  pthread_mutex_lock(&lock);
  process_closed = true;
  for (Instance *instance = instances, *next; instance; instance = next) {
    next = instance->next;
    collect_watchers_locked(instance, &to_stop, &stop_count, &stop_cap);
    if (!close_locked(instance)) result = 1;
    forget_if_done_locked(instance);
  }
  pthread_mutex_unlock(&lock);
  stop_collected_watchers(to_stop, stop_count);
  return result;
}

// Environments whose owner is still held (live, or closed with requests in flight).
uint64_t AuxMacUtilityPendingEnvironments(void) {
  if (getpid() != image_process) return UINT64_MAX;
  uint64_t count = 0;
  pthread_mutex_lock(&lock);
  for (Instance *instance = instances; instance; instance = instance->next) {
    count += instance->owner || instance->busy || instance->async_in_flight > 0;
  }
  pthread_mutex_unlock(&lock);
  return count;
}

bool aux_mu_begin_sync(Instance *instance, const char **refusal) {
  pthread_mutex_lock(&lock);
  const char *reason = instance->closed || !instance->owner ? "Native utility admission is closed"
                       : instance->busy                     ? "Native utility call is reentrant"
                                                            : NULL;
  if (!reason) instance->busy = true;
  pthread_mutex_unlock(&lock);
  if (refusal) *refusal = reason;
  return reason == NULL;
}

void aux_mu_end_sync(Instance *instance) {
  pthread_mutex_lock(&lock);
  instance->busy = false;
  if (instance->closed) {
    close_locked(instance);
    forget_if_done_locked(instance);
  }
  pthread_mutex_unlock(&lock);
}

bool aux_mu_begin_async(Instance *instance) {
  return aux_mu_begin_async_with_owner(instance, NULL);
}

bool aux_mu_begin_async_with_owner(Instance *instance, void **out_owner) {
  pthread_mutex_lock(&lock);
  bool admitted = !instance->closed && instance->owner != NULL;
  if (admitted) {
    instance->async_in_flight += 1;
    if (out_owner) *out_owner = instance->owner;
  }
  pthread_mutex_unlock(&lock);
  return admitted;
}

bool aux_mu_end_async(Instance *instance) {
  pthread_mutex_lock(&lock);
  bool gone = instance->environment_gone;
  if (instance->async_in_flight > 0) instance->async_in_flight -= 1;
  if (instance->closed) {
    close_locked(instance);
    forget_if_done_locked(instance);
  }
  pthread_mutex_unlock(&lock);
  return gone;
}

MDQueryCancelHandle *aux_mu_mdquery_handle_create(Instance *instance, uint32_t initial_refs) {
  MDQueryCancelHandle *handle = calloc(1, sizeof *handle);
  if (!handle) return NULL;
  pthread_mutex_lock(&lock);
  handle->instance = instance;
  handle->refs = initial_refs;
  handle->cancelled = instance->closed;
  handle->next = instance->active_queries;
  instance->active_queries = handle;
  pthread_mutex_unlock(&lock);
  return handle;
}

void aux_mu_mdquery_handle_set_work(MDQueryCancelHandle *handle, napi_async_work work) {
  pthread_mutex_lock(&lock);
  handle->async_work = work;
  pthread_mutex_unlock(&lock);
}

void aux_mu_mdquery_handle_cancel(MDQueryCancelHandle *handle, napi_env env_or_null) {
  napi_async_work to_cancel = NULL;
  pthread_mutex_lock(&lock);
  if (!handle->finished) {
    handle->cancelled = true;
    if (handle->done_sem) dispatch_semaphore_signal(handle->done_sem);
    if (!handle->started && env_or_null) to_cancel = handle->async_work;
  }
  pthread_mutex_unlock(&lock);
  if (to_cancel) napi_cancel_async_work(env_or_null, to_cancel);
}

bool aux_mu_mdquery_handle_begin_execute(MDQueryCancelHandle *handle) {
  pthread_mutex_lock(&lock);
  handle->started = true;
  bool keep_going = !handle->cancelled && (!handle->instance || !handle->instance->closed);
  pthread_mutex_unlock(&lock);
  return keep_going;
}

bool aux_mu_mdquery_handle_attach_waiter(MDQueryCancelHandle *handle, dispatch_semaphore_t done_sem) {
  pthread_mutex_lock(&lock);
  if (handle->cancelled || (handle->instance && handle->instance->closed)) {
    pthread_mutex_unlock(&lock);
    return false;
  }
  handle->done_sem = done_sem;
  pthread_mutex_unlock(&lock);
  return true;
}

bool aux_mu_mdquery_handle_detach_waiter(MDQueryCancelHandle *handle) {
  pthread_mutex_lock(&lock);
  bool cancelled = handle->cancelled || (handle->instance && handle->instance->closed);
  handle->done_sem = NULL;
  pthread_mutex_unlock(&lock);
  return cancelled;
}

bool aux_mu_mdquery_handle_is_cancelled(MDQueryCancelHandle *handle) {
  pthread_mutex_lock(&lock);
  bool cancelled = handle->cancelled || (handle->instance && handle->instance->closed);
  pthread_mutex_unlock(&lock);
  return cancelled;
}

void aux_mu_mdquery_handle_finish_and_release(MDQueryCancelHandle *handle) {
  bool should_free = false;
  pthread_mutex_lock(&lock);
  if (handle->instance) {
    for (MDQueryCancelHandle **link = &handle->instance->active_queries; *link; link = &(*link)->next) {
      if (*link == handle) {
        *link = handle->next;
        break;
      }
    }
    handle->next = NULL;
    handle->instance = NULL;
  }
  handle->finished = true;
  handle->async_work = NULL;
  handle->done_sem = NULL;
  if (handle->refs > 0) handle->refs -= 1;
  should_free = (handle->refs == 0);
  pthread_mutex_unlock(&lock);
  if (should_free) free(handle);
}

void aux_mu_mdquery_handle_release(MDQueryCancelHandle *handle) {
  bool should_free = false;
  pthread_mutex_lock(&lock);
  if (handle->refs > 0) handle->refs -= 1;
  should_free = (handle->refs == 0);
  pthread_mutex_unlock(&lock);
  if (should_free) free(handle);
}

bool aux_mu_fswatcher_register(Instance *instance, FsWatcher *watcher) {
  pthread_mutex_lock(&lock);
  if (instance->closed || !instance->owner) {
    pthread_mutex_unlock(&lock);
    return false;
  }
  aux_mu_fswatcher_set_next(watcher, instance->active_watchers);
  instance->active_watchers = watcher;
  pthread_mutex_unlock(&lock);
  return true;
}

void aux_mu_fswatcher_unregister(FsWatcher *watcher) {
  pthread_mutex_lock(&lock);
  for (Instance *instance = instances; instance; instance = instance->next) {
    FsWatcher *prev = NULL;
    for (FsWatcher *cur = instance->active_watchers; cur; prev = cur, cur = aux_mu_fswatcher_next(cur)) {
      if (cur == watcher) {
        FsWatcher *after = aux_mu_fswatcher_next(cur);
        if (prev) aux_mu_fswatcher_set_next(prev, after);
        else instance->active_watchers = after;
        aux_mu_fswatcher_set_next(cur, NULL);
        pthread_mutex_unlock(&lock);
        return;
      }
    }
  }
  pthread_mutex_unlock(&lock);
}

napi_value aux_mu_throw_type_error(napi_env env, const char *message) {
  napi_throw_type_error(env, NULL, message);
  return NULL;
}

napi_value aux_mu_throw_error(napi_env env, const char *message) {
  napi_throw_error(env, NULL, message);
  return NULL;
}

static const char *errno_code_name(int err) {
  switch (err) {
    case EPERM: return "EPERM";
    case ENOENT: return "ENOENT";
    case ESRCH: return "ESRCH";
    case EINTR: return "EINTR";
    case EIO: return "EIO";
    case ENXIO: return "ENXIO";
    case EBADF: return "EBADF";
    case EAGAIN: return "EAGAIN";
    case ENOMEM: return "ENOMEM";
    case EACCES: return "EACCES";
    case EFAULT: return "EFAULT";
    case EBUSY: return "EBUSY";
    case EEXIST: return "EEXIST";
    case EXDEV: return "EXDEV";
    case ENODEV: return "ENODEV";
    case ENOTDIR: return "ENOTDIR";
    case EISDIR: return "EISDIR";
    case EINVAL: return "EINVAL";
    case ENFILE: return "ENFILE";
    case EMFILE: return "EMFILE";
    case ENOTTY: return "ENOTTY";
    case ENOSPC: return "ENOSPC";
    case EROFS: return "EROFS";
    case EMLINK: return "EMLINK";
    case EPIPE: return "EPIPE";
    case ERANGE: return "ERANGE";
    case EOPNOTSUPP: return "ENOTSUP";
    case ENAMETOOLONG: return "ENAMETOOLONG";
    case ELOOP: return "ELOOP";
#if defined(ENOTSUP) && ENOTSUP != EOPNOTSUPP
    case ENOTSUP: return "ENOTSUP";
#endif
    default: return "EUNKNOWN";
  }
}

napi_value aux_mu_create_errno_error(napi_env env, const char *op, int err) {
  const char *code_name = errno_code_name(err);
  char message[256];
  snprintf(message, sizeof(message), "%s: %s (%s)", op, strerror(err), code_name);
  napi_value code_val = NULL, msg_val = NULL, error = NULL, errno_val = NULL;
  napi_create_string_utf8(env, code_name, NAPI_AUTO_LENGTH, &code_val);
  napi_create_string_utf8(env, message, NAPI_AUTO_LENGTH, &msg_val);
  if (napi_create_error(env, code_val, msg_val, &error) != napi_ok || !error) return NULL;
  if (napi_create_int32(env, err, &errno_val) == napi_ok && errno_val) {
    napi_set_named_property(env, error, "errno", errno_val);
  }
  return error;
}

napi_value aux_mu_throw_errno_error(napi_env env, const char *op, int err) {
  napi_value error = aux_mu_create_errno_error(env, op, err);
  if (error) napi_throw(env, error);
  else napi_throw_error(env, errno_code_name(err), strerror(err));
  return NULL;
}

// A malloc'd UTF-8 copy, or NULL when the value is not a string or contains NUL.
char *aux_mu_read_string(napi_env env, napi_value value) {
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, NULL, 0, &length) != napi_ok) return NULL;
  char *text = malloc(length + 1);
  if (!text) return NULL;
  if (napi_get_value_string_utf8(env, value, text, length + 1, &length) != napi_ok || strlen(text) != length) {
    free(text);
    return NULL;
  }
  return text;
}

static napi_value run(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  Instance *instance = NULL;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, (void **)&instance) != napi_ok || !instance)
    return aux_mu_throw_error(env, "Native utility callback unavailable");
  if (argc == 0) return aux_mu_throw_type_error(env, "run(command, input) requires a command");

  char *command = aux_mu_read_string(env, argv[0]);
  char *input = argc > 1 ? aux_mu_read_string(env, argv[1]) : strdup("");
  if (!command || !input) {
    free(command);
    free(input);
    return aux_mu_throw_type_error(env, "Native utility command and input must be strings without NUL");
  }

  pthread_mutex_lock(&lock);
  const char *refusal = instance->closed || !instance->owner ? "Native utility admission is closed"
                        : instance->busy                     ? "Native utility call is reentrant"
                                                             : NULL;
  if (!refusal) instance->busy = true;
  void *owner = instance->owner;
  pthread_mutex_unlock(&lock);

  char *output = refusal ? NULL : aux_mu_run(owner, command, input);
  free(command);
  free(input);
  if (refusal) return aux_mu_throw_error(env, refusal);
  aux_mu_end_sync(instance);
  if (!output) return aux_mu_throw_error(env, "Native utility returned no output");

  napi_value result = NULL;
  napi_create_string_utf8(env, output, NAPI_AUTO_LENGTH, &result);
  free(output);
  return result;
}

static void environment_cleanup(void *data) {
  if (getpid() != image_process) return;
  Instance *instance = data;
  FsWatcher **to_stop = NULL;
  size_t stop_count = 0, stop_cap = 0;
  pthread_mutex_lock(&lock);
  instance->environment_gone = true;
  collect_watchers_locked(instance, &to_stop, &stop_count, &stop_cap);
  close_locked(instance);
  forget_if_done_locked(instance);
  pthread_mutex_unlock(&lock);
  stop_collected_watchers(to_stop, stop_count);
}

// QuickLook and NSWorkspace callbacks can outlive a terminated worker. Take one extra
// reference on this image so a worker's Environment teardown never unmaps their code.
static void retain_own_image(void) {
  Dl_info info;
  if (dladdr((const void *)retain_own_image, &info) && info.dli_fname)
    dlopen(info.dli_fname, RTLD_NOLOAD | RTLD_NOW);
}

static bool define_fn(napi_env env, napi_value exports, const char *name, napi_callback cb, Instance *instance) {
  napi_value fn = NULL;
  if (napi_create_function(env, name, NAPI_AUTO_LENGTH, cb, instance, &fn) != napi_ok) return false;
  napi_property_descriptor property = {name, NULL, NULL, NULL, NULL, fn, napi_default, NULL};
  return napi_define_properties(env, exports, 1, &property) == napi_ok;
}

NAPI_MODULE_INIT() {
  retain_own_image();
  Instance *instance = calloc(1, sizeof *instance);
  if (!instance) return aux_mu_throw_error(env, "Mac utility host allocation failed");
  pthread_mutex_lock(&lock);
  bool admitted = !process_closed && getpid() == image_process && (instance->owner = aux_mu_create());
  if (admitted) instance->next = instances, instances = instance;
  pthread_mutex_unlock(&lock);
  if (!admitted) {
    free(instance);
    return aux_mu_throw_error(env, "Mac utility Environment attachment failed");
  }

  if (napi_add_env_cleanup_hook(env, environment_cleanup, instance) != napi_ok) {
    environment_cleanup(instance);
    return aux_mu_throw_error(env, "Mac utility host cleanup attachment failed");
  }

  if (!define_fn(env, exports, "run", run, instance) ||
      !define_fn(env, exports, "clonefile", aux_mu_clonefile, instance) ||
      !define_fn(env, exports, "processTable", aux_mu_process_table, instance) ||
      !define_fn(env, exports, "listListeners", aux_mu_list_listeners, instance) ||
      !define_fn(env, exports, "openpty", aux_mu_openpty, instance) ||
      !define_fn(env, exports, "resizePty", aux_mu_resize_pty, instance) ||
      !define_fn(env, exports, "mdQuery", aux_mu_md_query, instance) ||
      !define_fn(env, exports, "fileIcons", aux_mu_file_icons, instance) ||
      !define_fn(env, exports, "watchFs", aux_mu_watch_fs, instance)) {
    return aux_mu_throw_error(env, "Mac utility Environment attachment failed");
  }
  return exports;
}
