// The phone opens a bounded window even on imported chats without lifecycle rows, when timestamps tie.
export async function seedLongChat({caller, daemon, transcripts}) {
  const chat = await caller.sessions.create({accountId: 0});
  const scope = {accountId: 0, sessionId: chat.id};
  const db = daemon.data.stateDb(0).$client;
  const insert = db.prepare(`INSERT INTO session_turns(session_id, turn_id, user_message, final_assistant_message, files_changed, token_usage,
    started_at, last_message_timestamp, finished_at, jsonl_read_offset, jsonl_read_size, steering_messages, trailing_messages)
    VALUES (?, ?, ?, '[]', '[]', '{}', 1000, 1001, ?, ?, ?, '[]', '[]')`);
  const messages = Array.from({length: 10_000}, (_, i) => ({role: 'user', content: 'Q' + i, timestamp: 1000}));
  const rows = transcripts.appendRows(chat, messages);
  db.exec('BEGIN');
  try {
    rows.forEach((row, i) => insert.run(chat.id, 'turn-' + i, JSON.stringify([messages[i]]), i === rows.length - 1 ? null : 1002, Number(row.id), row.jsonlReadSize));
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  return {scope, rows};
}
