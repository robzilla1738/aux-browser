// Dedicated resumable macOS FSEventStream watcher for aux-macos-utilities.node:
// - watchFs(paths, options?, onEvents): FsWatcherHandle
// Each watcher owns its own FSEventStreamRef and private serial dispatch_queue_t,
// avoiding libuv's shared-stream recreation race (dropped final writes) and
// synchronous FSEventStreamStop stall during daemon shutdown.
#include "addon_internal.h"

#include <errno.h>
#include <inttypes.h>
#include <limits.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>

static const FSEventStreamEventFlags kMustRescanMask =
    kFSEventStreamEventFlagMustScanSubDirs |
    kFSEventStreamEventFlagUserDropped |
    kFSEventStreamEventFlagKernelDropped |
    kFSEventStreamEventFlagEventIdsWrapped |
    kFSEventStreamEventFlagRootChanged |
    kFSEventStreamEventFlagMount |
    kFSEventStreamEventFlagUnmount;

static const FSEventStreamEventFlags kModifiedMask =
    kFSEventStreamEventFlagItemModified |
    kFSEventStreamEventFlagItemInodeMetaMod |
    kFSEventStreamEventFlagItemXattrMod |
    kFSEventStreamEventFlagItemChangeOwner;

struct FsWatcher {
  Instance *instance;
  FSEventStreamRef stream;       // owned exclusively by `queue` after start
  dispatch_queue_t queue;        // private serial GCD queue
  pthread_mutex_t tsfn_lock;     // guards `tsfn` across queue callbacks & stop/finalize
  napi_threadsafe_function tsfn; // NULL once released or finalized
  char *device_uuid;             // immutable after creation
  _Atomic uint64_t latest_event_id;
  _Atomic bool stopped;
  _Atomic uint32_t refs;
  FsWatcher *next;               // owned by addon.c global lock
};

typedef struct FsEventItem {
  char *path;
  uint64_t event_id;
  uint32_t flags;
} FsEventItem;

typedef struct FsEventBatch {
  FsWatcher *watcher;  // non-owning; guaranteed alive while TSFN holds a ref
  FsEventItem *items;
  size_t count;
  uint64_t last_event_id;
  bool must_rescan;
  bool history_done;
} FsEventBatch;

FsWatcher *aux_mu_fswatcher_next(FsWatcher *watcher) { return watcher->next; }
void aux_mu_fswatcher_set_next(FsWatcher *watcher, FsWatcher *next) { watcher->next = next; }

void aux_mu_fswatcher_retain(FsWatcher *watcher) {
  atomic_fetch_add_explicit(&watcher->refs, 1, memory_order_relaxed);
}

static void fswatcher_destroy(FsWatcher *watcher) {
  if (watcher->queue) dispatch_release(watcher->queue);
  pthread_mutex_destroy(&watcher->tsfn_lock);
  free(watcher->device_uuid);
  free(watcher);
}

void aux_mu_fswatcher_release(FsWatcher *watcher) {
  if (atomic_fetch_sub_explicit(&watcher->refs, 1, memory_order_acq_rel) == 1) {
    fswatcher_destroy(watcher);
  }
}

static void free_batch(FsEventBatch *batch) {
  if (!batch) return;
  for (size_t i = 0; i < batch->count; ++i) free(batch->items[i].path);
  free(batch->items);
  free(batch);
}

static void fsevents_teardown_on_queue(void *ctx) {
  FsWatcher *watcher = ctx;
  if (watcher->stream) {
    FSEventStreamStop(watcher->stream);
    FSEventStreamInvalidate(watcher->stream);
    FSEventStreamRelease(watcher->stream);
    watcher->stream = NULL;
  }
  aux_mu_fswatcher_unregister(watcher);
  if (watcher->instance) {
    Instance *instance = watcher->instance;
    watcher->instance = NULL;
    aux_mu_end_async(instance);
  }
  // Drop the stream's ref (Ref 2).
  aux_mu_fswatcher_release(watcher);
}

static void fsevents_flush_on_queue(void *ctx) {
  FsWatcher *watcher = ctx;
  if (watcher->stream && !atomic_load_explicit(&watcher->stopped, memory_order_acquire)) {
    FSEventStreamFlushAsync(watcher->stream);
  }
  aux_mu_fswatcher_release(watcher);
}

static void fswatcher_release_tsfn(FsWatcher *watcher) {
  pthread_mutex_lock(&watcher->tsfn_lock);
  if (watcher->tsfn) {
    napi_release_threadsafe_function(watcher->tsfn, napi_tsfn_abort);
    watcher->tsfn = NULL;
  }
  pthread_mutex_unlock(&watcher->tsfn_lock);
}

// Non-blocking, idempotent, safe from any thread (JS, env cleanup, or FFI drain).
void aux_mu_fswatcher_stop(FsWatcher *watcher) {
  bool expected = false;
  if (!atomic_compare_exchange_strong_explicit(&watcher->stopped, &expected, true,
                                               memory_order_acq_rel, memory_order_acquire)) {
    return;
  }
  // Hold tsfn_lock across release so tsfn_finalize cannot let Node delete tsfn concurrently.
  fswatcher_release_tsfn(watcher);
  // Asynchronous teardown on the watcher's private serial queue; never blocks caller.
  dispatch_async_f(watcher->queue, watcher, fsevents_teardown_on_queue);
}

static void fsevents_callback(ConstFSEventStreamRef stream_ref, void *client_ctx, size_t num_events,
                              void *event_paths, const FSEventStreamEventFlags event_flags[],
                              const FSEventStreamEventId event_ids[]) {
  (void)stream_ref;
  FsWatcher *watcher = client_ctx;
  if (num_events == 0 || atomic_load_explicit(&watcher->stopped, memory_order_acquire)) return;

  FsEventBatch *batch = calloc(1, sizeof *batch);
  FsEventItem *items = calloc(num_events, sizeof *items);
  if (!batch || !items) {
    free(batch);
    free(items);
    return;
  }

  char **paths = (char **)event_paths;
  uint64_t max_id = atomic_load_explicit(&watcher->latest_event_id, memory_order_relaxed);
  bool must_rescan = false;
  bool history_done = false;
  size_t out_count = 0;

  for (size_t i = 0; i < num_events; ++i) {
    FSEventStreamEventFlags flags = event_flags[i];
    FSEventStreamEventId eid = event_ids[i];
    if ((flags & kMustRescanMask) != 0) must_rescan = true;
    if ((flags & kFSEventStreamEventFlagHistoryDone) != 0) history_done = true;
    if (eid != 0 && eid != kFSEventStreamEventIdSinceNow && eid > max_id) {
      max_id = eid;
    }
    const char *raw_path = paths[i] ? paths[i] : "";
    char *copy = strdup(raw_path);
    if (!copy) continue;
    items[out_count].path = copy;
    items[out_count].event_id = (uint64_t)eid;
    items[out_count].flags = (uint32_t)flags;
    out_count += 1;
  }

  if (max_id != 0 && max_id != kFSEventStreamEventIdSinceNow) {
    uint64_t prev = atomic_load_explicit(&watcher->latest_event_id, memory_order_relaxed);
    while (max_id > prev &&
           !atomic_compare_exchange_weak_explicit(&watcher->latest_event_id, &prev, max_id,
                                                  memory_order_release, memory_order_relaxed)) {
    }
  }

  batch->watcher = watcher;
  batch->items = items;
  batch->count = out_count;
  batch->last_event_id = max_id;
  batch->must_rescan = must_rescan;
  batch->history_done = history_done;

  napi_status status = napi_closing;
  pthread_mutex_lock(&watcher->tsfn_lock);
  if (watcher->tsfn && !atomic_load_explicit(&watcher->stopped, memory_order_acquire)) {
    status = napi_call_threadsafe_function(watcher->tsfn, batch, napi_tsfn_nonblocking);
  }
  pthread_mutex_unlock(&watcher->tsfn_lock);

  if (status != napi_ok) free_batch(batch);
}

static bool set_str(napi_env env, napi_value obj, const char *key, const char *val) {
  napi_value v = NULL;
  return napi_create_string_utf8(env, val, NAPI_AUTO_LENGTH, &v) == napi_ok &&
         napi_set_named_property(env, obj, key, v) == napi_ok;
}

static bool set_nullable_str(napi_env env, napi_value obj, const char *key, const char *val) {
  napi_value v = NULL;
  if (val) {
    if (napi_create_string_utf8(env, val, NAPI_AUTO_LENGTH, &v) != napi_ok) return false;
  } else {
    if (napi_get_null(env, &v) != napi_ok) return false;
  }
  return napi_set_named_property(env, obj, key, v) == napi_ok;
}

static bool set_uint32(napi_env env, napi_value obj, const char *key, uint32_t val) {
  napi_value v = NULL;
  return napi_create_uint32(env, val, &v) == napi_ok &&
         napi_set_named_property(env, obj, key, v) == napi_ok;
}

static bool set_bool(napi_env env, napi_value obj, const char *key, bool val) {
  napi_value v = NULL;
  return napi_get_boolean(env, val, &v) == napi_ok &&
         napi_set_named_property(env, obj, key, v) == napi_ok;
}

static void tsfn_call_js(napi_env env, napi_value js_cb, void *context, void *data) {
  FsWatcher *watcher = context;
  FsEventBatch *batch = data;
  if (!batch) return;
  if (!env || !js_cb || atomic_load_explicit(&watcher->stopped, memory_order_acquire)) {
    free_batch(batch);
    return;
  }

  napi_value payload = NULL, events = NULL;
  char id_buf[32];
  snprintf(id_buf, sizeof(id_buf), "%" PRIu64, batch->last_event_id);

  bool ok = napi_create_object(env, &payload) == napi_ok &&
            napi_create_array_with_length(env, batch->count, &events) == napi_ok &&
            set_nullable_str(env, payload, "deviceUuid", watcher->device_uuid) &&
            set_str(env, payload, "lastEventId", id_buf) &&
            set_bool(env, payload, "mustRescan", batch->must_rescan) &&
            set_bool(env, payload, "historyDone", batch->history_done) &&
            napi_set_named_property(env, payload, "events", events) == napi_ok;

  for (size_t i = 0; ok && i < batch->count; ++i) {
    const FsEventItem *it = &batch->items[i];
    uint32_t f = it->flags;
    snprintf(id_buf, sizeof(id_buf), "%" PRIu64, it->event_id);
    napi_value entry = NULL;
    ok = napi_create_object(env, &entry) == napi_ok &&
         set_str(env, entry, "path", it->path) &&
         set_str(env, entry, "eventId", id_buf) &&
         set_uint32(env, entry, "flags", f) &&
         set_bool(env, entry, "created", (f & kFSEventStreamEventFlagItemCreated) != 0) &&
         set_bool(env, entry, "removed", (f & kFSEventStreamEventFlagItemRemoved) != 0) &&
         set_bool(env, entry, "modified", (f & kModifiedMask) != 0) &&
         set_bool(env, entry, "renamed", (f & kFSEventStreamEventFlagItemRenamed) != 0) &&
         set_bool(env, entry, "isFile", (f & kFSEventStreamEventFlagItemIsFile) != 0) &&
         set_bool(env, entry, "isDir", (f & kFSEventStreamEventFlagItemIsDir) != 0) &&
         set_bool(env, entry, "isSymlink", (f & kFSEventStreamEventFlagItemIsSymlink) != 0) &&
         set_bool(env, entry, "mustScanSubDirs",
                  (f & (kFSEventStreamEventFlagMustScanSubDirs | kFSEventStreamEventFlagUserDropped |
                        kFSEventStreamEventFlagKernelDropped)) != 0) &&
         set_bool(env, entry, "rootChanged", (f & kFSEventStreamEventFlagRootChanged) != 0) &&
         set_bool(env, entry, "historyDone", (f & kFSEventStreamEventFlagHistoryDone) != 0) &&
         napi_set_element(env, events, (uint32_t)i, entry) == napi_ok;
  }

  free_batch(batch);
  if (!ok) return;

  napi_value undef = NULL;
  napi_get_undefined(env, &undef);
  napi_call_function(env, undef, js_cb, 1, &payload, NULL);
}

static void tsfn_finalize(napi_env env, void *finalize_data, void *finalize_hint) {
  (void)env;
  (void)finalize_hint;
  FsWatcher *watcher = finalize_data;
  pthread_mutex_lock(&watcher->tsfn_lock);
  watcher->tsfn = NULL;
  pthread_mutex_unlock(&watcher->tsfn_lock);
  aux_mu_fswatcher_release(watcher);
}

static void handle_finalize(napi_env env, void *finalize_data, void *finalize_hint) {
  (void)env;
  (void)finalize_hint;
  FsWatcher *watcher = finalize_data;
  if (watcher) aux_mu_fswatcher_release(watcher);
}

static napi_value handle_stop(napi_env env, napi_callback_info info) {
  FsWatcher *watcher = NULL;
  if (napi_get_cb_info(env, info, NULL, NULL, NULL, (void **)&watcher) == napi_ok && watcher) {
    aux_mu_fswatcher_stop(watcher);
  }
  napi_value undef = NULL;
  napi_get_undefined(env, &undef);
  return undef;
}

static napi_value handle_flush(napi_env env, napi_callback_info info) {
  FsWatcher *watcher = NULL;
  if (napi_get_cb_info(env, info, NULL, NULL, NULL, (void **)&watcher) == napi_ok && watcher) {
    if (!atomic_load_explicit(&watcher->stopped, memory_order_acquire)) {
      aux_mu_fswatcher_retain(watcher);
      dispatch_async_f(watcher->queue, watcher, fsevents_flush_on_queue);
    }
  }
  napi_value undef = NULL;
  napi_get_undefined(env, &undef);
  return undef;
}

static napi_value handle_current_event_id(napi_env env, napi_callback_info info) {
  FsWatcher *watcher = NULL;
  if (napi_get_cb_info(env, info, NULL, NULL, NULL, (void **)&watcher) != napi_ok || !watcher) {
    return aux_mu_throw_error(env, "Native watcher handle unavailable");
  }
  uint64_t eid = atomic_load_explicit(&watcher->latest_event_id, memory_order_acquire);
  if (eid == 0 || eid == kFSEventStreamEventIdSinceNow) {
    eid = (uint64_t)FSEventsGetCurrentEventId();
  }
  char buf[32];
  snprintf(buf, sizeof(buf), "%" PRIu64, eid);
  napi_value str = NULL;
  napi_create_string_utf8(env, buf, NAPI_AUTO_LENGTH, &str);
  return str;
}

static bool create_bound_method(napi_env env, napi_value obj, const char *name, napi_callback cb,
                                FsWatcher *watcher) {
  napi_value fn = NULL;
  if (napi_create_function(env, name, NAPI_AUTO_LENGTH, cb, watcher, &fn) != napi_ok) return false;
  aux_mu_fswatcher_retain(watcher);
  if (napi_add_finalizer(env, fn, watcher, handle_finalize, NULL, NULL) != napi_ok) {
    aux_mu_fswatcher_release(watcher);
    return false;
  }
  return napi_set_named_property(env, obj, name, fn) == napi_ok;
}

static char *copy_device_uuid(dev_t dev) {
  CFUUIDRef uuid = FSEventsCopyUUIDForDevice(dev);
  if (!uuid) return NULL;
  CFStringRef str = CFUUIDCreateString(kCFAllocatorDefault, uuid);
  CFRelease(uuid);
  if (!str) return NULL;
  char buf[64];
  char *out = CFStringGetCString(str, buf, sizeof(buf), kCFStringEncodingUTF8) ? strdup(buf) : NULL;
  CFRelease(str);
  return out;
}

static bool parse_event_id_arg(napi_env env, napi_value value, uint64_t *out) {
  napi_valuetype type = napi_undefined;
  if (napi_typeof(env, value, &type) != napi_ok) return false;
  if (type == napi_bigint) {
    bool lossless = false;
    uint64_t v = 0;
    if (napi_get_value_bigint_uint64(env, value, &v, &lossless) != napi_ok || !lossless || v == 0) return false;
    *out = v;
    return true;
  }
  if (type == napi_string) {
    char *text = aux_mu_read_string(env, value);
    if (!text) return false;
    if (text[0] < '0' || text[0] > '9') {
      free(text);
      return false;
    }
    errno = 0;
    char *end = NULL;
    unsigned long long parsed = strtoull(text, &end, 10);
    bool valid = (errno == 0 && end && *end == '\0' && parsed > 0);
    free(text);
    if (!valid) return false;
    *out = (uint64_t)parsed;
    return true;
  }
  return false;
}

static bool read_optional_bool(napi_env env, napi_value opts, const char *key, bool *out) {
  bool has = false;
  if (napi_has_named_property(env, opts, key, &has) != napi_ok || !has) return true;
  napi_value val = NULL;
  napi_valuetype type = napi_undefined;
  if (napi_get_named_property(env, opts, key, &val) != napi_ok || napi_typeof(env, val, &type) != napi_ok)
    return false;
  if (type == napi_undefined) return true;
  if (type != napi_boolean) return false;
  return napi_get_value_bool(env, val, out) == napi_ok;
}

napi_value aux_mu_watch_fs(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  Instance *instance = NULL;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, (void **)&instance) != napi_ok || !instance)
    return aux_mu_throw_error(env, "Native utility callback unavailable");
  if (argc < 2) return aux_mu_throw_type_error(env, "watchFs(paths, options?, onEvents) requires paths and callback");

  bool is_array = false;
  if (napi_is_array(env, argv[0], &is_array) != napi_ok || !is_array)
    return aux_mu_throw_type_error(env, "watchFs paths must be a non-empty array of strings");

  uint32_t path_count = 0;
  if (napi_get_array_length(env, argv[0], &path_count) != napi_ok || path_count == 0)
    return aux_mu_throw_type_error(env, "watchFs paths must be a non-empty array of strings");

  napi_value opts_val = NULL;
  napi_value cb_val = NULL;
  if (argc == 2) {
    cb_val = argv[1];
  } else {
    opts_val = argv[1];
    cb_val = argv[2];
  }

  napi_valuetype cb_type = napi_undefined;
  if (napi_typeof(env, cb_val, &cb_type) != napi_ok || cb_type != napi_function)
    return aux_mu_throw_type_error(env, "watchFs callback must be a function");

  uint64_t requested_since = kFSEventStreamEventIdSinceNow;
  bool has_since = false;
  char *expected_uuid = NULL;
  double latency_ms = 50.0;
  bool file_events = true;
  bool no_defer = true;
  bool watch_root = true;
  bool persistent = false;

  if (opts_val) {
    napi_valuetype opts_type = napi_undefined;
    if (napi_typeof(env, opts_val, &opts_type) != napi_ok) return NULL;
    if (opts_type != napi_undefined && opts_type != napi_null) {
      if (opts_type != napi_object) {
        return aux_mu_throw_type_error(env, "watchFs options must be an object");
      }
      bool has = false;
      if (napi_has_named_property(env, opts_val, "sinceWhen", &has) == napi_ok && has) {
        napi_value v = NULL;
        napi_valuetype t = napi_undefined;
        if (napi_get_named_property(env, opts_val, "sinceWhen", &v) != napi_ok || napi_typeof(env, v, &t) != napi_ok)
          return NULL;
        if (t != napi_undefined && t != napi_null) {
          if (!parse_event_id_arg(env, v, &requested_since)) {
            return aux_mu_throw_type_error(env, "watchFs sinceWhen must be a positive uint64 string or bigint");
          }
          has_since = true;
        }
      }
      if (napi_has_named_property(env, opts_val, "expectedDeviceUuid", &has) == napi_ok && has) {
        napi_value v = NULL;
        napi_valuetype t = napi_undefined;
        if (napi_get_named_property(env, opts_val, "expectedDeviceUuid", &v) != napi_ok ||
            napi_typeof(env, v, &t) != napi_ok)
          return NULL;
        if (t != napi_undefined && t != napi_null) {
          expected_uuid = aux_mu_read_string(env, v);
          if (!expected_uuid) {
            return aux_mu_throw_type_error(env, "watchFs expectedDeviceUuid must be a string without NUL");
          }
        }
      }
      if (napi_has_named_property(env, opts_val, "latencyMs", &has) == napi_ok && has) {
        napi_value v = NULL;
        napi_valuetype t = napi_undefined;
        if (napi_get_named_property(env, opts_val, "latencyMs", &v) != napi_ok || napi_typeof(env, v, &t) != napi_ok) {
          free(expected_uuid);
          return NULL;
        }
        if (t != napi_undefined) {
          if (t != napi_number || napi_get_value_double(env, v, &latency_ms) != napi_ok ||
              !(latency_ms >= 0.0 && latency_ms <= 60000.0)) {
            free(expected_uuid);
            return aux_mu_throw_type_error(env, "watchFs latencyMs must be a number between 0 and 60000");
          }
        }
      }
      if (!read_optional_bool(env, opts_val, "fileEvents", &file_events) ||
          !read_optional_bool(env, opts_val, "noDefer", &no_defer) ||
          !read_optional_bool(env, opts_val, "watchRoot", &watch_root) ||
          !read_optional_bool(env, opts_val, "persistent", &persistent)) {
        free(expected_uuid);
        return aux_mu_throw_type_error(env, "watchFs boolean options must be booleans");
      }
    }
  }

  // Check admission before touching the filesystem or creating OS streams.
  if (!aux_mu_begin_async(instance)) {
    free(expected_uuid);
    return aux_mu_throw_error(env, "Native utility admission is closed");
  }

  char **resolved_paths = calloc(path_count, sizeof(char *));
  if (!resolved_paths) {
    free(expected_uuid);
    aux_mu_end_async(instance);
    return aux_mu_throw_error(env, "Out of memory allocating watchFs paths");
  }

  dev_t primary_dev = 0;
  for (uint32_t i = 0; i < path_count; ++i) {
    napi_value elem = NULL;
    char *raw = NULL;
    if (napi_get_element(env, argv[0], i, &elem) != napi_ok || !(raw = aux_mu_read_string(env, elem)) ||
        raw[0] == '\0') {
      free(raw);
      for (uint32_t j = 0; j < i; ++j) free(resolved_paths[j]);
      free(resolved_paths);
      free(expected_uuid);
      aux_mu_end_async(instance);
      return aux_mu_throw_type_error(env, "watchFs paths must contain non-empty strings without NUL");
    }
    char canonical[PATH_MAX];
    char *rp = realpath(raw, canonical);
    int err = rp ? 0 : errno;
    free(raw);
    if (!rp) {
      for (uint32_t j = 0; j < i; ++j) free(resolved_paths[j]);
      free(resolved_paths);
      free(expected_uuid);
      aux_mu_end_async(instance);
      return aux_mu_throw_errno_error(env, "watchFs", err);
    }
    if (i == 0) {
      struct stat st;
      if (stat(canonical, &st) != 0) {
        err = errno;
        for (uint32_t j = 0; j < i; ++j) free(resolved_paths[j]);
        free(resolved_paths);
        free(expected_uuid);
        aux_mu_end_async(instance);
        return aux_mu_throw_errno_error(env, "watchFs", err);
      }
      primary_dev = st.st_dev;
    }
    resolved_paths[i] = strdup(canonical);
    if (!resolved_paths[i]) {
      for (uint32_t j = 0; j < i; ++j) free(resolved_paths[j]);
      free(resolved_paths);
      free(expected_uuid);
      aux_mu_end_async(instance);
      return aux_mu_throw_error(env, "Out of memory copying watchFs path");
    }
  }

  char *device_uuid = copy_device_uuid(primary_dev);
  bool uuid_mismatch = false;
  if (expected_uuid) {
    if (!device_uuid || expected_uuid[0] == '\0' || strcasecmp(device_uuid, expected_uuid) != 0) {
      uuid_mismatch = true;
    }
  }
  free(expected_uuid);

  FSEventStreamEventId effective_since =
      (has_since && !uuid_mismatch) ? (FSEventStreamEventId)requested_since : kFSEventStreamEventIdSinceNow;
  bool resumed = has_since && !uuid_mismatch && effective_since != kFSEventStreamEventIdSinceNow;

  CFMutableArrayRef cf_paths = CFArrayCreateMutable(kCFAllocatorDefault, (CFIndex)path_count, &kCFTypeArrayCallBacks);
  if (!cf_paths) {
    for (uint32_t i = 0; i < path_count; ++i) free(resolved_paths[i]);
    free(resolved_paths);
    free(device_uuid);
    aux_mu_end_async(instance);
    return aux_mu_throw_error(env, "Failed to allocate CFArray for watchFs");
  }
  for (uint32_t i = 0; i < path_count; ++i) {
    CFStringRef s = CFStringCreateWithCString(kCFAllocatorDefault, resolved_paths[i], kCFStringEncodingUTF8);
    if (!s) {
      CFRelease(cf_paths);
      for (uint32_t j = 0; j < path_count; ++j) free(resolved_paths[j]);
      free(resolved_paths);
      free(device_uuid);
      aux_mu_end_async(instance);
      return aux_mu_throw_error(env, "Invalid UTF-8 path in watchFs");
    }
    CFArrayAppendValue(cf_paths, s);
    CFRelease(s);
  }

  FsWatcher *watcher = calloc(1, sizeof *watcher);
  if (!watcher) {
    CFRelease(cf_paths);
    for (uint32_t i = 0; i < path_count; ++i) free(resolved_paths[i]);
    free(resolved_paths);
    free(device_uuid);
    aux_mu_end_async(instance);
    return aux_mu_throw_error(env, "Out of memory allocating FsWatcher");
  }

  pthread_mutex_init(&watcher->tsfn_lock, NULL);
  watcher->instance = instance;
  watcher->device_uuid = device_uuid;
  uint64_t initial_eid = resumed ? (uint64_t)effective_since : (uint64_t)FSEventsGetCurrentEventId();
  atomic_init(&watcher->latest_event_id, initial_eid);
  atomic_init(&watcher->stopped, false);
  // Refs: 1 = active stream / teardown, 2 = TSFN finalize. Bound methods retain their own refs.
  atomic_init(&watcher->refs, 2);
  watcher->queue = dispatch_queue_create("dev.aux.mu.fswatcher", DISPATCH_QUEUE_SERIAL);

  napi_value resource_name = NULL;
  bool tsfn_ok = watcher->queue != NULL &&
                 napi_create_string_utf8(env, "aux_mu_watch_fs", NAPI_AUTO_LENGTH, &resource_name) == napi_ok &&
                 napi_create_threadsafe_function(env, cb_val, NULL, resource_name, 0, 1, watcher, tsfn_finalize,
                                                 watcher, tsfn_call_js, &watcher->tsfn) == napi_ok;
  if (!tsfn_ok) {
    CFRelease(cf_paths);
    for (uint32_t i = 0; i < path_count; ++i) free(resolved_paths[i]);
    free(resolved_paths);
    aux_mu_end_async(instance);
    fswatcher_destroy(watcher);
    return aux_mu_throw_error(env, "Failed to initialize watchFs threadsafe callback");
  }
  if (!persistent) {
    napi_unref_threadsafe_function(env, watcher->tsfn);
  }

  FSEventStreamContext stream_ctx;
  memset(&stream_ctx, 0, sizeof(stream_ctx));
  stream_ctx.info = watcher;

  FSEventStreamCreateFlags flags = kFSEventStreamCreateFlagNone;
  if (file_events) flags |= kFSEventStreamCreateFlagFileEvents;
  if (no_defer) flags |= kFSEventStreamCreateFlagNoDefer;
  if (watch_root) flags |= kFSEventStreamCreateFlagWatchRoot;

  watcher->stream = FSEventStreamCreate(kCFAllocatorDefault, fsevents_callback, &stream_ctx, cf_paths, effective_since,
                                        (CFTimeInterval)(latency_ms / 1000.0), flags);
  CFRelease(cf_paths);

  if (!watcher->stream) {
    for (uint32_t i = 0; i < path_count; ++i) free(resolved_paths[i]);
    free(resolved_paths);
    fswatcher_release_tsfn(watcher);
    aux_mu_end_async(instance);
    // Drop stream ref; TSFN finalize drops the remaining ref.
    aux_mu_fswatcher_release(watcher);
    return aux_mu_throw_error(env, "FSEventStreamCreate failed");
  }

  FSEventStreamSetDispatchQueue(watcher->stream, watcher->queue);

  if (!FSEventStreamStart(watcher->stream)) {
    FSEventStreamInvalidate(watcher->stream);
    FSEventStreamRelease(watcher->stream);
    watcher->stream = NULL;
    for (uint32_t i = 0; i < path_count; ++i) free(resolved_paths[i]);
    free(resolved_paths);
    fswatcher_release_tsfn(watcher);
    aux_mu_end_async(instance);
    aux_mu_fswatcher_release(watcher);
    return aux_mu_throw_error(env, "FSEventStreamStart failed");
  }

  if (!aux_mu_fswatcher_register(instance, watcher)) {
    for (uint32_t i = 0; i < path_count; ++i) free(resolved_paths[i]);
    free(resolved_paths);
    aux_mu_fswatcher_stop(watcher);
    return aux_mu_throw_error(env, "Native utility admission is closed");
  }

  napi_value handle = NULL, js_paths = NULL;
  bool built = napi_create_object(env, &handle) == napi_ok &&
               napi_create_array_with_length(env, path_count, &js_paths) == napi_ok &&
               set_nullable_str(env, handle, "deviceUuid", watcher->device_uuid) &&
               set_bool(env, handle, "deviceUuidMismatch", uuid_mismatch) &&
               set_bool(env, handle, "resumed", resumed) &&
               create_bound_method(env, handle, "stop", handle_stop, watcher) &&
               create_bound_method(env, handle, "flush", handle_flush, watcher) &&
               create_bound_method(env, handle, "currentEventId", handle_current_event_id, watcher);

  for (uint32_t i = 0; built && i < path_count; ++i) {
    napi_value s = NULL;
    built = napi_create_string_utf8(env, resolved_paths[i], NAPI_AUTO_LENGTH, &s) == napi_ok &&
            napi_set_element(env, js_paths, i, s) == napi_ok;
  }
  for (uint32_t i = 0; i < path_count; ++i) free(resolved_paths[i]);
  free(resolved_paths);

  if (built) {
    built = napi_set_named_property(env, handle, "paths", js_paths) == napi_ok;
  }
  if (!built) {
    aux_mu_fswatcher_stop(watcher);
    return aux_mu_throw_error(env, "Failed to build watchFs handle");
  }
  return handle;
}
