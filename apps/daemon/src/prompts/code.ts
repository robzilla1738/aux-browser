export const PULL_REQUEST_TOOL_NAME = 'pull_request';
export const ISSUE_TOOL_NAME = 'issue';

export const PULL_REQUEST_TOOL = Object.freeze({
  description: [
    'Work with this chat’s pull request on GitHub, through the user’s own gh sign-in. Without `number` it is the branch’s.',
    'Actions:',
    '- read: its state, head, checks, review, description, comments and reviews, and open review threads.',
    '- logs: the failing part of each failed check’s log, or of `check`. Use it instead of gh run view.',
    '- watch: Aux wakes you when a check fails, all pass, someone comments or reviews, or it conflicts, until it merges or closes. End your turn after starting it; the watch stays on, so do not call it again on a wake. unwatch stops it.',
    '- rerun: run the failed checks, or `check`, again.',
    '- merge: merge with `method`, default the first the repository allows. It merges only the head you last read: read it first, and again after new commits.',
    '- comment: post `body` on it.',
    '- guide: read the saved review guide. To generate one, give generate:true and the base and head from reviewDiff.',
    '- stack: after reviewDiff, use its head and base to show GitHub stack dependencies, checks and queue state.',
    '- reviewDiff: list changed files, or show one `path` with LEFT and RIGHT line numbers and the base and head commits.',
    '- draftReview: save one private review using those `head` and `base` commits, a `verdict`, optional summary `body` and `notes` anchored to one diff side each. With a saved draft, readReview shows its current `draftId` before editing it.',
    '- reviewActivity: read GitHub viewed-file progress and review threads and their IDs. markViewed and markUnviewed name `path`. replyThread names `threadId` and `body`; resolveThread and reopenThread name only `threadId`. For all five changes, supply the base and head read from reviewActivity.',
    '- submitReview: publish that saved draft by `draftId` on GitHub. discardReview removes a saved draft, and a pending GitHub review with it.',
    '- push: push existing commits. To also commit a fix, give `message` and the exact repository-relative `paths`. Set `all: true` only when the user asks to commit all changes.',
    '- create: push this branch and open one with `title` and `body`; it names the chat’s linked issues.',
    'The outward actions (rerun, merge, comment, push, create, the five review-thread changes, submitReview and a discard that removes a GitHub review) ask the user first unless this chat has full access. To babysit a pull request: read, logs, fix what fails, push, watch, and end your turn.',
  ].join('\n'),
  params: Object.freeze({
    number: 'Default: the pull request of the chat’s branch.',
    check: 'A check’s name, as read lists it.',
    method: 'merge, squash or rebase.',
    message: 'push: a commit message when also committing files.',
    paths: 'push: exact repository-relative paths to commit, including the destination of a rename. No globs or folders.',
    all: 'push: commit every changed file when explicitly requested. Omit when choosing paths or pushing existing commits.',
    offset: 'read: skip this many of its comments and reviews, oldest first. Default: all.',
    limit: 'read: at most this many comments and reviews.',
    body: 'Markdown.',
  }),
});

export const ISSUE_TOOL = Object.freeze({
  description: [
    'Work with the GitHub issues of this chat’s repository, through the user’s own gh sign-in.',
    'Actions: list (open ones, or `state`; `query` is GitHub search), read (with its comments), comment (`body`), link and unlink.',
    'Create with `title` and optional `body`. Edit the title or body, or use addLabels, removeLabels, addAssignees and removeAssignees. Close with an optional reason (completed or not planned), or reopen. An outward change asks the user first unless this chat has full access.',
    'Link every issue you start work from: the user sees it on the chat’s Code card, and a pull request from this chat names it ("Fixes #n").',
  ].join('\n'),
  params: Object.freeze({
    query: 'GitHub issue search, such as label:bug.',
    offset: 'list: skip this many issues; read: skip this many comments, oldest first.',
    limit: 'list: at most this many issues (default 100); read: at most this many comments (default all).',
    body: 'Markdown.',
  }),
});

export const DEV_SERVER_TOOL_NAME = 'dev_server';
export const DEV_SERVER_TOOL = Object.freeze({
  description: [
    'Start a dev server or another program that should keep running for the user (a site’s `npm run dev`, an API, a watcher), in this chat’s folder.',
    'Aux runs it in the background, keeps it running after your turn, shows it in the chat with its address and a Stop, and stops it when the chat is deleted or Aux quits.',
    'Use this rather than your own shell, background tasks, nohup or &: a program started those ways ends with your turn. Then give the user its address.',
    'The same command already running is that server. It answers once the server listens on a port, ends, or 15 seconds have passed, with its ports and the end of its output.',
  ].join('\n'),
  params: Object.freeze({
    command: 'The command as you would type it in a shell in the chat’s folder, such as `npm run dev`.',
  }),
});
