import {useEffect, useRef, useState} from 'react';

/** A value shown for at least `ms` before the next replaces it, so a line that follows quick steps does not flicker.
 * Passing `resetKey` (e.g. `chatId`) immediately drops any held value from the previous key without waiting `ms`. */
export function useHeld<Value>(value: Value, ms: number, resetKey?: unknown): Value {
  const [state, setState] = useState<{key: unknown; value: Value}>(() => ({key: resetKey, value}));
  const shownAt = useRef(0);
  const current = state.key === resetKey ? state.value : value;
  useEffect(() => {
    if (state.key !== resetKey) {
      shownAt.current = 0;
      setState({key: resetKey, value});
      return;
    }
    if (value === state.value) return;
    const wait = Math.max(0, shownAt.current + ms - Date.now());
    const timer = setTimeout(() => ((shownAt.current = Date.now()), setState({key: resetKey, value})), wait);
    return () => clearTimeout(timer);
  }, [value, state.key, state.value, ms, resetKey]);
  return current;
}
