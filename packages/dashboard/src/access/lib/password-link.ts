import type { AppDto, PrincipalGrantDto } from '@fabrika/iam-contract'
import { ApiError } from '../../lib/api'

/**
 * The applications a password link may land in: each one where the person holds an active grant of its own that the
 * caller administers, never one of the installation's own apps (the console is the default, with no application).
 * It mirrors IAM's check of `passwords.issueEnrollment`/`issueReset`: a grant with no app reaches only the installation's
 * apps, a lapsed one reaches nothing, and a user administrator names only an application it administers (`canManage`).
 * An offered application can still be refused for having no registered return origin, which only IAM knows.
 * `apps` is null when the application list could not be read; the grants alone decide then.
 */
export function passwordLinkApps(
	grants: readonly Pick<PrincipalGrantDto, 'app' | 'expiresAt' | 'canManage'>[],
	apps: readonly Pick<AppDto, 'id' | 'installation'>[] | null,
	nowSeconds: number,
): string[] {
	const installation = new Set(apps?.filter((app) => app.installation).map((app) => app.id))
	const offered = new Set<string>()
	for (const grant of grants) {
		if (grant.app === null || installation.has(grant.app) || !grant.canManage) continue
		if (grant.expiresAt !== null && grant.expiresAt <= nowSeconds) continue
		offered.add(grant.app)
	}
	return [...offered].sort()
}

/** What the console says when IAM refuses a password link; `app` is the application's name as the page shows it. */
export function passwordLinkFailure(cause: unknown, app: string | null): string {
	if (!(cause instanceof ApiError)) return 'Could not issue the password link.'
	if (app !== null && cause.httpStatus === 409) {
		if (cause.message === 'application has no registered origin') {
			return `${app} has no registered address to return people to yet, so the link cannot end there. `
				+ 'Choose Installation console, or issue the link after the application has been deployed.'
		}
		if (cause.message === 'principal holds no grant at the application') {
			return `This person no longer holds access to ${app}. Add access there first, or choose Installation console.`
		}
	}
	return cause.message
}
