// The framework's own job over people's access, in a module of its own: the build recipe schedules it without the runtime.

/**
 * The reading of whose access changed, for the job that declares `memberChanges` (ADR-0111). A reserved name with `-`,
 * which no `c.cron` name can take.
 */
export const MEMBER_CHANGES_JOB = 'fabrika-member-changes'
export const MEMBER_CHANGES_SCHEDULE = '* * * * *'
