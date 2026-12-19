import type {Attachment} from '../messages.ts';

export type StashedPrompt = {id: string; savedAt: number; text: string; attachments: Attachment[]};
export type StashEntry = Pick<StashedPrompt, 'id' | 'savedAt'> & {preview: string; attachmentCount: number};
export type PromptStash = {
  list(scope: string): Promise<StashEntry[]>;
  read(scope: string, id: string): Promise<StashedPrompt | undefined>;
  save(scope: string, prompt: StashedPrompt): Promise<void>;
  remove(scope: string, id: string): Promise<void>;
};

/** Use device-local storage with room for files that have yet to be uploaded. Listing never reads the file bytes. */
export function createPromptStash(database: IDBFactory): PromptStash {
  let connection: Promise<IDBDatabase> | undefined;
  const open = () => connection ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = database.open('aux-chat-prompt-stash', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('prompts');
      request.result.createObjectStore('entries');
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); connection = undefined; };
      resolve(db);
    };
    request.onerror = () => {
      connection = undefined;
      reject(request.error);
    };
  });

  async function read<T>(store: string, key: IDBValidKey | IDBKeyRange, many = false): Promise<T> {
    const db = await open();
    return new Promise((resolve, reject) => {
      const table = db.transaction(store).objectStore(store);
      const request = many ? table.getAll(key) : table.get(key);
      request.onsuccess = () => resolve(request.result as T);
      request.onerror = () => reject(request.error);
    });
  }

  async function write(update: (prompts: IDBObjectStore, entries: IDBObjectStore) => void): Promise<void> {
    const db = await open();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(['prompts', 'entries'], 'readwrite');
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      update(transaction.objectStore('prompts'), transaction.objectStore('entries'));
    });
  }

  return {
    async list(scope) {
      const entries = await read<StashEntry[]>('entries', IDBKeyRange.bound([scope], [scope, []], false, true), true);
      return entries.sort((left, right) => right.savedAt - left.savedAt);
    },
    read: (scope, id) => read('prompts', [scope, id]),
    save: (scope, prompt) => write((prompts, entries) => {
      const {id, savedAt, text, attachments} = prompt;
      const key = [scope, id];
      const preview = text.trim() || attachments.map(file => file.name).filter(Boolean).join(', ');
      prompts.put(prompt, key);
      entries.put({id, savedAt, preview: preview.slice(0, 180), attachmentCount: attachments.length} satisfies StashEntry, key);
    }),
    remove: (scope, id) => write((prompts, entries) => {
      prompts.delete([scope, id]);
      entries.delete([scope, id]);
    }),
  };
}
