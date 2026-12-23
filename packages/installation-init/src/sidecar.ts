// The sidecar of an installation whose workflow signs in through GitHub's OIDC tokens (ADR-0025): the files every such
// repository holds, and the order `platform init` makes one in. A provider brings its templates, what trusts the
// workflow in its cloud, and the variables the workflow reads; no secret is among them.
//
// - **The workflow, the README and the `.gitignore` are the CLI's**, rewritten by every `init`, so a fix to the
//   generated pipeline reaches an installation on its operator's next run.
// - **`fabrika.ref` is the operator's**: written only when absent, since bumping it is how an installation is
//   upgraded, and a refresh that reset it would roll it back. An existing one is checked to be a tag, as the workflow
//   checks again at run time.
// - **Each step that leaves the machine is confirmed first**, and a declined one stops every later one.

import { resolve } from 'node:path'
import type { Confirmations } from './confirmations'
import type { EnvironmentConfig } from './environment'
import { GITHUB_SUBJECT_CLAIMS, type GithubRepositoryIds } from './github-oidc'
import { assertPinnedTag } from './pin'
import { branchProtectionCommand, environmentPolicyCommand, environmentReviewerCommand, type ProtectionOutcome } from './protection'
import type { SidecarScaffoldInput, SidecarScaffoldResult } from './scaffold'

/** The file that pins which published fabrika tag this installation runs. */
export const FABRIKA_REF_FILE = 'fabrika.ref'
/** The generated pipeline, CLI-owned. */
export const SIDECAR_WORKFLOW_PATH = '.github/workflows/platform.yml'
/** What every sidecar holds: the CLI-owned three and the operator's write-once pin. */
export const SIDECAR_FILES: readonly string[] = ['.gitignore', 'README.md', FABRIKA_REF_FILE, SIDECAR_WORKFLOW_PATH]

export interface SidecarFiles {
	/** The directory with the provider's `gitignore`, `README.md` and `platform.yml`. */
	readonly templates: string
	/** What replaces each `{{NAME}}`. GitHub's own `${{ … }}` expressions hold none of these names. */
	readonly placeholders: Readonly<Record<string, string>>
	/** The published fabrika tag to pin, written only when `fabrika.ref` does not exist yet. */
	readonly fabrikaRef: string
}

/** One template with every placeholder replaced. */
export async function renderSidecarTemplate({ templates, placeholders }: Omit<SidecarFiles, 'fabrikaRef'>, name: string): Promise<string> {
	const raw = await Bun.file(resolve(templates, name)).text()
	return Object.entries(placeholders).reduce((text, [placeholder, value]) => text.replaceAll(`{{${placeholder}}}`, value), raw)
}

/** Writes a sidecar's files into `dir`: the CLI's three always, `fabrika.ref` only when absent. */
export async function materializeSidecar(dir: string, files: SidecarFiles): Promise<void> {
	assertPinnedTag(files.fabrikaRef)
	const existing = await readPinnedTag(dir)
	if (existing !== undefined) assertPinnedTag(existing)
	await Bun.write(resolve(dir, '.gitignore'), await renderSidecarTemplate(files, 'gitignore'))
	await Bun.write(resolve(dir, 'README.md'), await renderSidecarTemplate(files, 'README.md'))
	await Bun.write(resolve(dir, SIDECAR_WORKFLOW_PATH), await renderSidecarTemplate(files, 'platform.yml'))
	if (existing === undefined) await Bun.write(resolve(dir, FABRIKA_REF_FILE), `${files.fabrikaRef}\n`)
}

/** What a checkout's `fabrika.ref` holds, or `undefined` when it has none. */
export async function readPinnedTag(dir: string): Promise<string | undefined> {
	const file = Bun.file(resolve(dir, FABRIKA_REF_FILE))
	return (await file.exists()) ? (await file.text()).trim() : undefined
}

/** What `init` does on GitHub, through `gh`; every one of them confirmed first. Replaced in tests. */
export interface SidecarGithub {
	repositoryExists(repo: string): Promise<boolean>
	scaffold(input: SidecarScaffoldInput): Promise<SidecarScaffoldResult>
	/** The repository's owner's and its own numeric ids. */
	repositoryIds(repo: string): Promise<GithubRepositoryIds>
	/** Customizes the `sub` of the repository's OIDC tokens to `claims`. */
	setSubjectClaims(repo: string, claims: readonly string[]): Promise<void>
	configureEnvironment(config: EnvironmentConfig): Promise<void>
	triggerWorkflow(repo: string): Promise<void>
}

export interface SidecarInit {
	/** What each line starts with: the provider's name. */
	readonly provider: string
	/** `<owner>/<name>`. */
	readonly repo: string
	readonly checkoutDir: string
	readonly fabrikaRef: string
	/** The GitHub Environment, named after the installation's environment. */
	readonly environment: string
	/** Every file `materialize` writes, which the scaffold stages. */
	readonly files: readonly string[]
	readonly materialize: (dir: string) => Promise<void>
	/** The cloud's side: what the operator is asked, what is lost when they decline, and what lets the workflow in. */
	readonly trust: {
		readonly question: string
		/** What the declined step would have made: "no role was made". */
		readonly declined: string
		/** Applies it for the repository of these ids, and answers the Environment's variables. None is a secret. */
		apply(ids: GithubRepositoryIds): Promise<Readonly<Record<string, string>>>
	}
	/** What the reviewer's block says before the command that adds one, and after the missing protection. */
	readonly reviewer: { readonly before: readonly string[]; readonly after: readonly string[] }
	readonly github: SidecarGithub
	readonly confirmations: Confirmations
	/** A block the operator acts on: a title and its lines. */
	readonly action: (title: string, lines: readonly string[]) => void
	readonly log: (line: string) => void
}

/** Makes or refreshes the sidecar. `null` when the operator declined a step, which stops every later one. */
export async function runSidecarInit(input: SidecarInit): Promise<{ readonly triggered: boolean } | null> {
	const { repo, environment, github, fabrikaRef, trust } = input
	const log = (line: string): void => input.log(`${input.provider}: ${line}`)
	const confirm = (question: string): Promise<boolean> => input.confirmations.confirm(question)
	const exists = await github.repositoryExists(repo)
	if (!(await confirm(exists ? `Refresh the workflow on ${repo} and push?` : `Create ${repo} (private) and push the workflow?`))) {
		log('nothing was changed')
		return null
	}
	// The scaffold's commits carry `[skip ci]` (`scaffold.ts`), so this push, which touches the workflow's own path,
	// starts no run: only the operator's answer below does.
	const scaffolded = await github.scaffold({ repo, dir: input.checkoutDir, files: [...input.files], materialize: input.materialize })
	const pinned = (await readPinnedTag(scaffolded.dir)) ?? ''
	if (pinned !== fabrikaRef) log(`the existing pin ${pinned} was kept; fabrika.ref is the operator's, and bumping it upgrades`)

	const ids = await github.repositoryIds(repo)
	if (!(await confirm(trust.question))) {
		log(`the repository is pushed; ${trust.declined}, so its workflow cannot run yet. Run init again when ready`)
		return null
	}
	await github.setSubjectClaims(repo, GITHUB_SUBJECT_CLAIMS)
	const vars = { ...(await trust.apply(ids)) }
	if (!(await confirm(`Write ${Object.keys(vars).join(', ')} to the ${environment} Environment of ${repo}?`))) {
		log('the Environment holds nothing yet, so the workflow cannot run. Run init again when ready')
		return null
	}
	let policy: ProtectionOutcome | undefined
	await github.configureEnvironment({
		repo,
		environment,
		secrets: {},
		vars,
		onProtection: (outcome) => {
			policy = outcome
		},
	})
	input.action('OPERATOR ACTION: require a person to approve every upgrade', [
		...input.reviewer.before,
		environmentReviewerCommand(repo, environment),
		...missingProtectionLines(repo, environment, scaffolded.branchProtection, policy),
		...input.reviewer.after,
	])

	if (pinned !== fabrikaRef) {
		log(`no run was started: ${repo} pins ${pinned}, not ${fabrikaRef}. Bump fabrika.ref and push to upgrade`)
		return { triggered: false }
	}
	if (!(await confirm(`Run the platform workflow on ${repo} now (with a reviewer, it waits for an approval)?`))) return { triggered: false }
	await github.triggerWorkflow(repo)
	log(`the platform workflow is started: https://github.com/${repo}/actions`)
	return { triggered: true }
}

/**
 * What of the sidecar's protection is missing, for the block beside the reviewer's command: `main`'s rule (without it the
 * Environment's branch policy admits every branch), the Environment's branch policy, and, where GitHub's plan refused
 * a rule, that the same plan offers no required reviewer either. Nothing when both are in place.
 */
function missingProtectionLines(
	repo: string,
	environment: string,
	branch: ProtectionOutcome | undefined,
	policy: ProtectionOutcome | undefined,
): string[] {
	const lines: string[] = []
	if (branch?.applied !== true) {
		lines.push(
			`main is NOT protected (${branch?.reason ?? 'not checked'}); until it is, the Environment's branch policy admits every branch:`,
			branch?.command ?? branchProtectionCommand(repo),
		)
	}
	if (policy?.applied !== true) {
		lines.push(
			`The ${environment} Environment is NOT restricted to main (${policy?.reason ?? 'not set'}):`,
			policy?.command ?? environmentPolicyCommand(repo, environment),
		)
	}
	if ([branch, policy].some((outcome) => outcome?.reason?.includes('not offered on this plan') === true)) {
		lines.push(
			"GitHub's plan does not offer these rules on a private repository, nor a required reviewer: there, whoever can push to main or",
			'start the workflow signs in unapproved. Move the sidecar to a plan that offers them before relying on it.',
		)
	}
	return lines
}
