// Actions an agent holds only by name (ADR-0109 §1): what a declaration needs for a grant to name it. The build and the
// artifact parser both read this list.

import { agentGrantScopeTokens, type ContractArtifact, MAX_AGENT_GRANT_ACTION_LENGTH, parseAgentGrantScope } from '@fabrika/auth-core'

/** One marked action and why no grant could name it. */
export interface ConsentActionProblem {
	readonly where: string
	readonly problem: string
}

/** Every problem of the artifact's `consentActions`; none when it declares none. */
export function consentActionProblems(artifact: ContractArtifact): ConsentActionProblem[] {
	return (artifact.consentActions ?? []).flatMap((action) => {
		const refuse = (problem: string): ConsentActionProblem[] => [{ where: `action '${action}'`, problem }]
		if (!Object.hasOwn(artifact.actions, action)) return refuse('is not an action of the contract')
		if (parseAgentGrantScope(agentGrantScopeTokens({ scope: { mode: 'read', within: null }, actions: [action] })) === null) {
			return refuse(`asks to be named, and an agent's grant cannot name it (allowed: at most ${MAX_AGENT_GRANT_ACTION_LENGTH} characters)`)
		}
		return []
	})
}
