# Chat fixtures

Chats for the chat logic's tests (`src/chat/transcript.test.ts`, `src/chat/view/streaming-blocks.test.ts`), written by [build/chat-fixtures.mjs](../../build/chat-fixtures.mjs) from the helpers in `src/chat/testing.ts`. Every word in them was written for the fixture; no model, daemon or person's data is involved.

Each file is `{name, source: "synthetic", messages, frames}`:

- `messages`: the chat as `sessions.messages` returns it, timestamps counted from 1.
- `frames`: the `event` frames of `/agents/chat/:sessionId` for the chat, in order (`{op: "event", runId, seq, event}`, with `runId` the fixture's name): `agent_start` and `turn_start`, each assistant message as its streamed `message_start`, `message_update` and `message_end` events, the other messages as `message_start` and `message_end`, a `tool_execution_end` and `turn_end` after each tool result, and `agent_end`. Replaying `frames` gives the rows of `messages`.

| File | What it holds |
| --- | --- |
| `plain-answer.json` | A question and one text answer |
| `answer-with-thinking.json` | A thinking block, then text |
| `tool-success.json` | Text and a tool call (`fixture_lookup`), its result and a closing answer |
| `tool-failure.json` | A tool call (`fixture_fail`) whose result is an error, then a closing answer |
| `stopped-turn.json` | An answer cut off: `stopReason: "aborted"`, `errorMessage: "Request was aborted"` |
| `queued-message.json` | A second question sent after the first answer, then answered |
| `approval.json` | The tool call of `tool-success` paused for approval: `frames` up to the tool result, `framesAfterAllow` from it on, `messagesWhileSuspended` and `sessionWhileSuspended` (`{suspension: {type: "approval", toolCallId}}`) as the chat reads while it waits |

`message_update` frames carry `assistantMessageEvent` only; `toolcall_end` carries no tool call, so a tool call's arguments are its joined `toolcall_delta` strings parsed as JSON. `turn_start`, `turn_end` and `tool_execution_*` are the loop's own events, which the UI does not read: a reducer must ignore them.

Regenerate them with `node apps/agent-extension/build/chat-fixtures.mjs`; the checks workflow runs it and fails when the files differ.
