// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// Versioned macOS module boundary. Calls and callbacks run on the UI thread.
// UTF-8 pointers last through a call only. No callbacks after destroy returns.
#ifndef AUX_WEBKIT_SUPPORT_H_
#define AUX_WEBKIT_SUPPORT_H_
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
  AUX_WK_COMMIT = 1,  // committed main frame URL, including same-document updates
  AUX_WK_TITLE,       // document title
  AUX_WK_READY,       // final URL
  AUX_WK_FAILURE,     // localized description, failed provisional navigation
  AUX_WK_NEW_TAB,     // new tab HTTP(S) GET URL
  AUX_WK_CRASH,       // web content process exited
  AUX_WK_LINK,        // top-level user GET. Return 1 to hand off to Aux.
  AUX_WK_AUDIO,       // media changed; read the latest snapshot with media_state
  AUX_WK_LOADING,     // "1" for loading, "0" for stopped
  AUX_WK_SECURITY     // connection changed. Read the live, committed page only.
} AuxWKEvent;

typedef int (*AuxWKNotify)(void* owner, AuxWKEvent event, const char* value);

// Keep the signed V1 entry point stable. A host must check the table
// revision before accessing any field beyond version.
enum { AUX_WK_API_VERSION = 3 };

typedef enum {
  AUX_WK_PLAY, AUX_WK_PAUSE, AUX_WK_PREVIOUS, AUX_WK_NEXT,
  AUX_WK_MUTE, AUX_WK_UNMUTE, AUX_WK_TOGGLE_PIP
} AuxWKMediaCommand;

typedef struct {
  int active;
  int playing;
  int previous_track;
  int next_track;
  int picture_in_picture;
  const char* title;  // UTF-8, borrowed until the next main loop iteration
} AuxWKMediaState;

typedef struct {
  uint32_t version;
  // Parent is an NSView*. Fit its bounds and track resizing. Start hidden.
  // Storage UUID is shared per isolated profile. private:<uuid> shares a
  // volatile store only while at least one matching private pane is live.
  void* (*create)(void* parent, const char* storage_uuid, void* owner, AuxWKNotify notify);
  void (*destroy)(void* pane);
  void (*load)(void* pane, const char* url);
  void (*show)(void* pane, int visible);
  void (*focus)(void* pane);
  void (*reload)(void* pane);
  void (*stop)(void* pane);
  int (*can_go)(void* pane, int direction);  // -1 back, +1 forward
  void (*go)(void* pane, int direction);
  void (*zoom)(void* pane, double factor);
  void (*reparent)(void* pane, void* parent);  // NULL detaches without unloading
  // After the last pane closes, keep the UI loop alive until done(context).
  void (*prepare_shutdown)(void* context, void (*done)(void*));
  // Returns a retained SecTrustRef for a matching committed HTTPS document.
  // The caller releases the reference and validates the chain off the UI thread.
  const void* (*copy_server_trust)(void* pane, const char* url, int* only_secure_content);
  AuxWKMediaState (*media_state)(void* pane);
  void (*media_command)(void* pane, AuxWKMediaCommand command);
  // Immutable NSDictionary of extension ID to path, version, installation,
  // API permissions and allowed/denied HTTP(S) match patterns, by profile.
  // Values are strings or arrays of strings. The module retains its snapshot.
  void (*set_extensions)(void* pane, const void* catalog);
  // Only for an explicit toolbar click. Zero leaves the action to Chromium.
  int (*extension_action)(void* pane, const char* extension_id);
} AuxWKAPI;

typedef const AuxWKAPI* (*AuxWKEntryPoint)(void);
__attribute__((visibility("default"))) const AuxWKAPI* AuxWebKitV1(void);
#ifdef __cplusplus
}
#endif
#endif
