/* See THIRD_PARTY.md for applicable source credits. */
import {lines} from './text.ts';

export const PATCH_TOOL_NAME = 'apply_patch';

/** The grammar a provider that takes one constrains the call's text to (pi-ai `openai_lark`). */
export const PATCH_GRAMMAR = `start: begin_patch hunk+ end_patch
begin_patch: "*** Begin Patch" LF
end_patch: "*** End Patch" LF?

hunk: add_hunk | delete_hunk | update_hunk
add_hunk: "*** Add File: " filename LF add_line+
delete_hunk: "*** Delete File: " filename LF
update_hunk: "*** Update File: " filename LF change_move? change?

filename: /(.+)/
add_line: "+" /(.*)/ LF -> line

change_move: "*** Move to: " filename LF
change: (change_context | change_line)+ eof_line?
change_context: ("@@" | "@@ " /(.+)/) LF
change_line: ("+" | "-" | " ") /(.*)/ LF
eof_line: "*** End of File" LF

%import common.LF
`;

/** `overwrite`: the Aux Code variant, which may also replace, delete and move files, as its `write_file` replaces them. */
export const patchToolText = ({overwrite = false}: {overwrite?: boolean} = {}) => ({
  description: lines(
    `Change files with a patch: ${overwrite ? 'add, update, move or delete' : 'add or update'} one or more files in one call. The patch is all applied or not at all.`,
    'Format:',
    '*** Begin Patch',
    '*** Add File: notes/todo.md',
    '+Every line of a new file starts with +',
    '*** Update File: src/app.py',
    ...overwrite ? ['*** Move to: src/main.py'] : [],
    '@@ def greet():',
    '-    print("Hi")',
    '+    print("Hello")',
    ...overwrite ? ['*** Delete File: obsolete.txt'] : [],
    '*** End Patch',
    'In an Update, `@@` (optionally with a line such as a function\'s first) starts each change; lines start with a space (kept), `-` (removed) or `+` (added). Give about three kept lines around each change so it is found once, copied from the file as it is now. Paths are relative to the working folder.',
    overwrite ? 'An Add replaces a file that exists.' : 'An Add makes a file that does not exist yet; change an existing one with an Update.',
  ),
  params: {input: 'The whole patch, from *** Begin Patch to *** End Patch.'},
});
