// What a deploy prints when it ends. Every entry that deploys prints it, so no notice is left unsaid.

import type { DeployStepResult } from '@fabrika/provider-contract'
import type { CloudflareDeployResult } from './provider'

const formatDuration = (step: DeployStepResult): string => {
	if (step.startedAt === undefined || step.finishedAt === undefined) {
		return ''
	}
	return ` (${step.finishedAt - step.startedAt}ms)`
}

const ICON: Readonly<Record<DeployStepResult['status'], string>> = {
	succeeded: '✓',
	failed: '✗',
	skipped: '∅',
}

/**
 * The block printed when a deploy ends, an application's or the platform's own: the steps on stdout, then what needs the operator (`notices`) on
 * stderr, which the console's run log marks, and last, where the eye lands when the run ends.
 */
export const deployResultBlock = (result: CloudflareDeployResult): { readonly stdout: readonly string[]; readonly stderr: readonly string[] } => {
	const stdout = [`\n${result.appId} → ${result.env}: ${result.status}`]
	for (const step of result.steps) {
		stdout.push(`  ${ICON[step.status]} ${step.id} — ${step.status}${formatDuration(step)}`)
		if (step.error !== undefined) stdout.push(`      ${step.error}`)
	}
	const notices = result.notices ?? []
	const stderr = notices.length === 0 ? [] : [`\nNeeds attention (${notices.length}):`, ...notices.map((notice) => `  ! ${notice}`)]
	return { stdout, stderr }
}

export const printDeployResult = (result: CloudflareDeployResult): void => {
	const block = deployResultBlock(result)
	for (const line of block.stdout) console.log(line)
	for (const line of block.stderr) console.error(line)
}
