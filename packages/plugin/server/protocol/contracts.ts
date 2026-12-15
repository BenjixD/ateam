import type { TaskStateName } from './types';

/** States an assignee may set with task_update. */
export const UPDATE_STATES: readonly TaskStateName[] = ['working', 'input-required', 'auth-required', 'completed', 'failed', 'rejected'];

/** The longest a task_wait call blocks. */
export const MAX_WAIT_SECONDS = 60;
