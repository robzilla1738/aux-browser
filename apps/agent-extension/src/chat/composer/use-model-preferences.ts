import {useEffect, useState} from 'react';
import {NO_PREFERENCES, PREFERENCES_KEY, readPreferences, type ModelPreferences} from './models.ts';

const savedPreferences = (): ModelPreferences => {
  try {
    return readPreferences(localStorage.getItem(PREFERENCES_KEY));
  } catch {
    return NO_PREFERENCES;
  }
};

/** The starred and hidden models, followed live as other menus and pages change them. */
export function useModelPreferences(): [ModelPreferences, (next: ModelPreferences) => void] {
  const [preferences, setPreferences] = useState(savedPreferences);
  useEffect(() => {
    const changed = (event: StorageEvent) => { if (!event.key || event.key === PREFERENCES_KEY) setPreferences(savedPreferences()); };
    const local = () => setPreferences(savedPreferences());
    window.addEventListener(PREFERENCES_KEY, local);
    window.addEventListener('storage', changed);
    return () => {
      window.removeEventListener(PREFERENCES_KEY, local);
      window.removeEventListener('storage', changed);
    };
  }, []);
  const save = (next: ModelPreferences) => {
    setPreferences(next);
    try {
      localStorage.setItem(PREFERENCES_KEY, JSON.stringify(next));
      window.dispatchEvent(new Event(PREFERENCES_KEY));
    } catch {
      // Storage refused: the choice holds for this menu while the page lives.
    }
  };
  return [preferences, save];
}
