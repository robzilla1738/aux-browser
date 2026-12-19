import {z} from 'zod';

export const githubRoutineRule = z.object({
  projectId: z.string(), repository: z.string(), repoId: z.string(), restRepoId: z.number().int().positive().nullable(),
  root: z.string(), configuredRepository: z.string(), selectedAccount: z.string().nullable(), login: z.string(), armedAt: z.number(),
  kind: z.enum(['check', 'pullRequestOpened']), outcome: z.enum(['success', 'failure']).nullable(),
  check: z.string().nullable(), branch: z.string().nullable(), eventOnly: z.boolean(),
});

export type GitHubRoutineRule = z.infer<typeof githubRoutineRule>;
