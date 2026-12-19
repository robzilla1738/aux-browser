// The `code` namespace's own module tests (git, checkpoints, Restore, scripts, worktrees, pull requests, the terminal's
// state machine), run with this daemon's suite. The namespace is Aux's module reused as it is (src/namespaces/code.ts),
// so its tests are the module's, imported rather than copied.
import '../../../vendor/aux-daemon/code.test.mjs';
import '../../../vendor/aux-daemon/code-terminal-state.test.mjs';
import '../../../vendor/aux-daemon/code-pull-request-watch.test.mjs';
import '../../../vendor/aux-daemon/code-review.test.mjs';
import '../../../vendor/aux-daemon/code-pr-links.test.mjs';
