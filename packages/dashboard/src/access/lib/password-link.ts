import { type AppDto, PASSWORD_ACTION_APP_REFUSALS, type PrincipalGrantDto } from '@fabrika/iam-contract'
import { ApiError } from '../../lib/api'

/**
 * The applications a password link may land in: each one where the person holds an active grant of its own that the
 * caller administers. Never one of the installation's own apps (the console is the default, with no application), and
 * never an external application, which has no registered return origin (ADR-0089).
 * It mirrors IAM's check of `passwords.issueEnrollment`/`issueReset`: a grant with no app reaches only the installation's
 * apps, a lapsed one reaches nothing, and a user administrator names only an application it administers (`canManage`).
 * An offered application can still be refused for having no registered return origin, which only IAM knows.
 * `apps` is null when the application list could not be read; the grants alone decide then.
 */
export function passwordLinkApps(
	grants: readonly Pick<PrincipalGrantDto, 'app' | 'expiresAt' | 'canManage'>[],
	apps: readonly Pick<AppDto, 'id' | 'installation' | 'externalApplication'>[] | null,
	nowSeconds: number,
): string[] {
	const excluded = new Set(apps?.filter((app) => app.installation || app.externalApplication).map((app) => app.id))
	const offered = new Set<string>()
	for (const grant of grants) {
		if (grant.app === null || excluded.has(grant.app) || !grant.canManage) continue
		if (grant.expiresAt !== null && grant.expiresAt <= nowSeconds) continue
		offered.add(grant.app)
	}
	return [...offered].sort()
}

/** What the console says when IAM refuses a password link; `app` is the application's name as the page shows it. */
export function passwordLinkFailure(cause: unknown, app: string | null): string {
	if (!(cause instanceof ApiError)) return 'Could not issue the password link.'
	if (app !== null && cause.httpStatus === 409) {
		if (cause.message === PASSWORD_ACTION_APP_REFUSALS.noOrigin) {
			return `${app} has no registered address to return people to, so the link cannot end there. `
				+ 'Choose Installation console, or, if the application has not been deployed yet, issue the link after its first deploy.'
		}
		if (cause.message === PASSWORD_ACTION_APP_REFUSALS.noGrant) {
			return `This person no longer holds access to ${app}. Add access there first, or choose Installation console.`
		}
	}
	return cause.message
}
