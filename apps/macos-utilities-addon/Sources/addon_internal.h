// Shared internal custody, error, and N-API helpers for aux-macos-utilities.node.
#ifndef AUX_MACOS_UTILITIES_ADDON_INTERNAL_H
#define AUX_MACOS_UTILITIES_ADDON_INTERNAL_H

#define NAPI_VERSION 8
#include <CoreServices/CoreServices.h>
#include <dispatch/dispatch.h>
#include <node_api.h>
#include <pthread.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef struct Instance Instance;
typedef struct FsWatcher FsWatcher;

typedef struct MDQueryCancelHandle {
  Instance *instance;
  dispatch_semaphore_t done_sem;
  napi_async_work async_work;
  bool started;
  bool cancelled;
  bool finished;
  uint32_t refs;
  struct MDQueryCancelHandle *next;
} MDQueryCancelHandle;

// One per Node Environment (main thread and each worker that loads the addon).
// An instance whose Environment is gone stays listed until its in-flight sync
// calls, OS callbacks, and libuv async workers have completed.
struct Instance {
  void *owner;  // NULL once released
  bool busy, closed, environment_gone;
  size_t async_in_flight;
  MDQueryCancelHandle *active_queries;
  FsWatcher *active_watchers;
  struct Instance *next;
};

// Swift side (Owner.swift).
char *aux_mu_file_icon_base64(void *owner, const char *path, int32_t pixels);

// Custody and lifecycle helpers (addon.c).
bool aux_mu_begin_sync(Instance *instance, const char **refusal);
void aux_mu_end_sync(Instance *instance);
bool aux_mu_begin_async(Instance *instance);
bool aux_mu_begin_async_with_owner(Instance *instance, void **out_owner);
bool aux_mu_end_async(Instance *instance);  // returns true if environment is already gone
MDQueryCancelHandle *aux_mu_mdquery_handle_create(Instance *instance, uint32_t initial_refs);
void aux_mu_mdquery_handle_set_work(MDQueryCancelHandle *handle, napi_async_work work);
void aux_mu_mdquery_handle_cancel(MDQueryCancelHandle *handle, napi_env env_or_null);
bool aux_mu_mdquery_handle_begin_execute(MDQueryCancelHandle *handle);
bool aux_mu_mdquery_handle_attach_waiter(MDQueryCancelHandle *handle, dispatch_semaphore_t done_sem);
bool aux_mu_mdquery_handle_detach_waiter(MDQueryCancelHandle *handle);
bool aux_mu_mdquery_handle_is_cancelled(MDQueryCancelHandle *handle);
void aux_mu_mdquery_handle_finish_and_release(MDQueryCancelHandle *handle);
void aux_mu_mdquery_handle_release(MDQueryCancelHandle *handle);
bool aux_mu_fswatcher_register(Instance *instance, FsWatcher *watcher);
void aux_mu_fswatcher_unregister(FsWatcher *watcher);
void aux_mu_fswatcher_retain(FsWatcher *watcher);
void aux_mu_fswatcher_release(FsWatcher *watcher);
void aux_mu_fswatcher_stop(FsWatcher *watcher);
FsWatcher *aux_mu_fswatcher_next(FsWatcher *watcher);
void aux_mu_fswatcher_set_next(FsWatcher *watcher, FsWatcher *next);

// N-API argument and error helpers (addon.c).
napi_value aux_mu_throw_type_error(napi_env env, const char *message);
napi_value aux_mu_throw_error(napi_env env, const char *message);
napi_value aux_mu_create_errno_error(napi_env env, const char *op, int err);
napi_value aux_mu_throw_errno_error(napi_env env, const char *op, int err);
char *aux_mu_read_string(napi_env env, napi_value value);

// Native bindings (native_ops.c).
napi_value aux_mu_clonefile(napi_env env, napi_callback_info info);
napi_value aux_mu_process_table(napi_env env, napi_callback_info info);
napi_value aux_mu_list_listeners(napi_env env, napi_callback_info info);
napi_value aux_mu_openpty(napi_env env, napi_callback_info info);
napi_value aux_mu_resize_pty(napi_env env, napi_callback_info info);
napi_value aux_mu_md_query(napi_env env, napi_callback_info info);
napi_value aux_mu_file_icons(napi_env env, napi_callback_info info);
napi_value aux_mu_watch_fs(napi_env env, napi_callback_info info);

#endif  // AUX_MACOS_UTILITIES_ADDON_INTERNAL_H
