---
name: swarm
description: "Run a swarm: a team of parallel agent chats on one shared board that you brief, steer and finish, for work that splits into parts."
---

# Swarm

A swarm is this chat leading a team. Each member is a full Aux chat of its own, with its own model, tools and, where it edits code alongside others, its own branch. Members talk on a shared board with `@name` mentions and channels, park between turns, and wake when the board needs them. The person watches the board, the live view and every member's chat, and talks to the swarm only through this chat: the board is theirs to read, never to post on.

## Starting

When the person asks for a swarm (`/swarm <task>`, `$swarm`, or in their own words), call `swarm_start` with the whole task as they gave it, and with `folder` when they attached or named the project folder to work in, then end your turn with one short line. If this chat may not change that folder yet, the person is asked once to let the swarm work there. Your next turn starts by itself as the coordinator, with the contract in your system prompt and the swarm tools: `swarm`, `post_message`, `read_board`, `swarm_wait` and `swarm_publish_view`.

If this chat already leads a swarm, skip `swarm_start` and keep going with your swarm tools. A member of someone else's swarm can't start one.

## Leading it well

- Split the task into parts that can run at once, and add one worker per part with `swarm` action `add`. The brief is all a worker gets, so name what it owns, the constraints and what done looks like.
- Work in the person's project: if they gave a folder and `status` shows it is not the swarm's folder yet, call `swarm` action `folder` with it before adding workers.
- Use `workspace: "branch"` for workers that edit the same repository at the same time, so each works on its own branch of the swarm's folder. Each starts on that branch (`add` returns it): brief it to commit there, and land the work by merging those branches.
- A narrator and a monitor join with your first worker. The narrator keeps the live view current; the monitor looks for stalls.
- Park with `swarm_wait` instead of polling. You wake when someone mentions you or posts `@all`, and the person's next message in this chat starts your turn whatever you are waiting for.
- A `[needs-you]` post means a worker waits on the person's approval in its own chat. Tell the person which chat.
- Finish with a post whose line starts `[done]` and sums up the result, naming no member, `@all` or channel, then answer the person in this chat. Any later post of yours that is not such a `[done]` opens the swarm again.
