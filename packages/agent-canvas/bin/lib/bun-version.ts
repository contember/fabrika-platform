/** The first Bun whose queued builds read directories anew (oven-sh/bun#49710). */
const FIXED_IN = '1.5.0'

/** What a user on an older Bun has to know when the daemon starts, or null. The daemon runs on the CLI's own Bun. */
export function bunVersionWarning(version: string): string | null {
	if (Bun.semver.order(version, FIXED_IN) >= 0) return null
	return `Warning: Bun ${version} is older than ${FIXED_IN}: a push right behind another may work from a stale directory listing and not `
		+ `find a just-created file that the canvas imports (oven-sh/bun#49710). If that happens, push again; Bun ${FIXED_IN} fixes it.`
}
