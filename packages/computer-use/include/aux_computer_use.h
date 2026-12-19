#ifndef AUX_COMPUTER_USE_H
#define AUX_COMPUTER_USE_H
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif

typedef struct auxcu_session auxcu_session;
typedef int32_t auxcu_status;
typedef uint32_t auxcu_action;

enum {
    AUXCU_OK = 0,
    AUXCU_INVALID_ARGUMENT = 1,
    AUXCU_ACCESSIBILITY_REQUIRED = 2,
    AUXCU_STALE_WINDOW = 3,
    AUXCU_STALE_CONTROL = 4,
    AUXCU_ACTION_DENIED = 5,
    AUXCU_ACTION_UNAVAILABLE = 6,
    AUXCU_SECURE_INPUT = 7,
    AUXCU_DISPATCH_FAILED = 8,
    AUXCU_CANCELLED = 9,
    AUXCU_CLOSED = 10,
    AUXCU_SCREEN_RECORDING_REQUIRED = 11,
    AUXCU_CAPTURE_FAILED = 12,
    AUXCU_ENCODING_FAILED = 13
};

enum {
    AUXCU_PRESS = 1u << 0,
    AUXCU_CONFIRM = 1u << 1,
    AUXCU_INCREMENT = 1u << 2,
    AUXCU_DECREMENT = 1u << 3,
    AUXCU_SHOW_MENU = 1u << 4,
    AUXCU_PICK = 1u << 5,
    AUXCU_CANCEL = 1u << 6, /* The target's AXCancel action. */
    AUXCU_OPEN = 1u << 7,
    AUXCU_REPLACE_TEXT = 1u << 8,
    AUXCU_FOCUS = 1u << 9,
    AUXCU_SELECT = 1u << 10,
    AUXCU_EXPAND = 1u << 11,
    AUXCU_COLLAPSE = 1u << 12,
    AUXCU_SCROLL_UP = 1u << 13,
    AUXCU_SCROLL_DOWN = 1u << 14,
    AUXCU_SCROLL_LEFT = 1u << 15,
    AUXCU_SCROLL_RIGHT = 1u << 16,
    AUXCU_SCROLL_TO_VISIBLE = 1u << 17
};

enum {
    AUXCU_PERMISSION_ACCESSIBILITY = 1u,
    AUXCU_PERMISSION_SCREEN_RECORDING = 2u
};

uint32_t auxcu_v1_abi_version(void);
uint32_t auxcu_v1_permissions(void);

/* Returned JSON is a NUL-terminated UTF-8 string owned by the caller.
   Call auxcu_v1_free exactly once on each successful result. */
auxcu_status auxcu_v1_windows(char **json);
void auxcu_v1_free(char *json);

/* Pass zero for read-only. A session belongs to exactly one window.
   Use a worker thread. Calls may wait for the target application. */
auxcu_status auxcu_v1_create(int32_t pid, uint32_t window_id, auxcu_action allowed,
                             auxcu_session **out);
auxcu_status auxcu_v1_snapshot(auxcu_session *session, uint32_t limit, char **json);

/* Supply the control UUID from the latest snapshot and exactly one action.
   text is UTF-8 for REPLACE_TEXT and NULL otherwise. Strings are borrowed
   only until the call returns. Inspect again after each dispatch attempt. */
auxcu_status auxcu_v1_perform(auxcu_session *session, const char *id,
                              auxcu_action action, const char *text);

/* Cancel interrupts outstanding work but allows new requests.
   Close permanently stops new requests without waiting for in-flight AX calls.
   Neither operation reverses an action already submitted to macOS. */
void auxcu_v1_cancel(auxcu_session *session);
void auxcu_v1_close(auxcu_session *session);

/* Once all callers have returned, destroy the session exactly once.
   Destroy implicitly closes the session if needed. */
void auxcu_v1_destroy(auxcu_session *session);

#ifdef __cplusplus
}
#endif
#endif
