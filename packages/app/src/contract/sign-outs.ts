// Which sites of a contract may end a person's sessions (`signsOut`, ADR-0104 §6), checked over the artifact, so the
// build and every reader of an approved artifact refuse the same ones.

import { type ContractArtifact, JOB_SITE_PREFIX } from '@fabrika/auth-core'

export interface SignOutProblem {
	readonly where: string
	readonly problem: string
}

export const SIGNS_OUT_ALLOWED = "(allowed: signsOut: 'self' or 'members' on a mutation with session: 'live'; signsOut: 'finish' on a cron job)"

/** What the contract's `signsOut` declarations break; nothing for a contract that declares none. */
export function signOutProblems(artifact: ContractArtifact): SignOutProblem[] {
	const problems: SignOutProblem[] = []
	const starting: string[] = []
	const finishing: string[] = []
	for (const [site, reach] of Object.entries(artifact.declared ?? {})) {
		if (reach.signsOut === undefined) continue
		const job = site.startsWith(JOB_SITE_PREFIX)
		const where = job ? `job '${site.slice(JOB_SITE_PREFIX.length)}'` : `procedure '${site}'`
		const refuse = (problem: string): void => {
			problems.push({ where, problem })
		}
		if (job !== (reach.signsOut === 'finish')) {
			refuse(`declares signsOut: '${reach.signsOut}' ${SIGNS_OUT_ALLOWED}`)
			continue
		}
		if (reach.signsOut === 'finish') {
			if (Object.hasOwn(artifact.jobs, site.slice(JOB_SITE_PREFIX.length))) finishing.push(where)
			else refuse("declares signsOut: 'finish' and is no job of the contract")
			continue
		}
		starting.push(where)
		const row = artifact.endpoints.find((endpoint) => endpoint.id === site)
		if (row === undefined || row.kind !== 'mutation' || row.source.kind !== 'mount') {
			refuse(`declares signsOut: '${reach.signsOut}' and is no mutation of an RPC mount ${SIGNS_OUT_ALLOWED}`)
			continue
		}
		if (row.session !== 'live') {
			refuse(`declares signsOut: '${reach.signsOut}' without session: 'live': only a person at a browser signs anybody out, never a key`)
		}
		if (reach.signsOut === 'self') continue
		const action = artifact.members?.signOut
		if (action === undefined) {
			refuse(
				"declares signsOut: 'members', and the vocabulary names no action for it (allowed: members: { manage, list, signOut: '<action>' })",
			)
			continue
		}
		const { requirement } = row
		if (requirement?.kind !== 'action' || requirement.action !== action || requirement.access.form !== 'app') {
			refuse(`declares signsOut: 'members' under another access than members.signOut (allowed: access: { action: '${action}', app: true })`)
		}
	}
	if (starting.length === 0) {
		// IAM takes such a job's word for who asked, so an application in which nobody can ask has none.
		problems.push(...finishing.map((where) => ({
			where,
			problem:
				"declares signsOut: 'finish', and nothing in the contract starts a sign-out (allowed: beside a mutation with signsOut: 'self' or 'members')",
		})))
	}
	if (finishing.length === 0) {
		// Without one, a request IAM did not answer would stay pending for good, and the person signed in.
		const needs = "needs a cron job that finishes what IAM did not answer (allowed: app.cron('* * * * *', { signsOut: 'finish', … }))"
		problems.push(...starting.map((where) => ({ where, problem: `declares signsOut, which ${needs}` })))
		if (artifact.members?.signOut !== undefined) problems.push({ where: 'members.signOut', problem: needs })
	}
	return problems
}
