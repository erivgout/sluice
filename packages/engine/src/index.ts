/**
 * Download orchestration. Deliberately transport-agnostic: nothing here may
 * reference `chrome.*` / `browser.*`, so the scheduler is testable in plain Node.
 *
 * M3 fills this in — see PLAN §5.6:
 *   export { Scheduler } from './scheduler';
 *   export { OpfsSegmentStore } from './store';
 *   export type { Job, JobState } from './job';
 */

/** Placeholder export so the module is a module until M3 lands. */
export const ENGINE_PROTOCOL_VERSION = 1;
