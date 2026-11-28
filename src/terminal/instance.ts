import type { Shell } from './shell';

/** The single terminal, so the editor's Run button can type into it. */
export const terminal: { shell: Shell | null } = { shell: null };
