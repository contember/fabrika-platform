/**
 * The per-account base repo `<org>/fabrika-platform`: which files it carries, and the one migration that
 * must stop a refresh. The create/clone/commit/push mechanics are shared
 * (`@fabrika/installation-init`); everything here is Cloudflare's answer to what gets written.
 *
 * `fabrika.ref` is written ONLY when absent (operator-owned after creation — bumping it is how you roll a new
 * base), and so is `data-jurisdiction.json`, for a new installation or when asked for; `platform.yml` / `README.md` / `.gitignore`
 * are CLI-owned and refreshed every run.
 */

import { builtinEmailProviderVariables } from '@fabrika/email/providers'
import {
	INITIAL_SCAFFOLD_COMMIT_MESSAGE,
	probe,
	type ProtectionOutcome,
	REFRESH_SCAFFOLD_COMMIT_MESSAGE,
	scaffoldSidecarRepository,
	type SidecarScaffoldEffects,
	warn,
} from '@fabrika/installation-init'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { DATA_JURISDICTION_FILE, type DataJurisdictionInForce, type DataJurisdictionSetting, parseDataJurisdiction } from '../data-jurisdiction'
import { cloudflareEmailProviders } from '../email'
import type { DataJurisdictionChoice } from './init-options'

const TEMPLATES = resolve(import.meta.dir, 'templates')

/**
 * All scaffold files we ever `git add` (the CLI-owned trio + the operator-owned, write-once `fabrika.ref` pin).
 */
const ALL_FILES = ['.gitignore', 'README.md', 'fabrika.ref', '.github/workflows/platform.yml']
const LEGACY_REF_FILES = ['vozka.ref', 'propustka.ref']

export { INITIAL_SCAFFOLD_COMMIT_MESSAGE, REFRESH_SCAFFOLD_COMMIT_MESSAGE }

/** What `init` states of the data jurisdiction in a repository that states nothing yet. */
export interface JurisdictionStatement {
	/** The operator's own choice; absent, `setting` goes only to a new installation. */
	readonly chosen?: DataJurisdictionChoice
	/** Whether nothing was installed yet. An existing installation's stores lie outside, so only a choice states a jurisdiction there. */
	readonly newInstallation: boolean
	readonly setting: DataJurisdictionInForce
	/** The day the operator asked the exceptions to end on, which a file that exists already does not take. */
	readonly exceptionsUntil?: string
}

export interface ScaffoldInput {
	/** The base repo, e.g. `acme/fabrika-platform`. */
	repo: string
	/** The account label (positional `init` arg) — substituted into the templates + the env/summary names. */
	account: string
	/** Local directory to check the repo out into. */
	dir: string
	dataJurisdiction: JurisdictionStatement
}

/** Result of scaffolding: the local checkout dir + whether the repo was freshly created. */
export interface ScaffoldResult {
	dir: string
	created: boolean
	/** What the repository's `data-jurisdiction.json` states after the run; absent without one. */
	dataJurisdiction?: DataJurisdictionSetting
	/** Set only for a repository this run created; absent means an existing repo was left as it is. */
	branchProtection?: ProtectionOutcome
}

/**
 * Render a template: replace every `{{ACCOUNT}}` token, and the mail placeholders with the built-in providers, so a
 * provider added to the registry reaches the workflow and the README without a template edit.
 */
async function renderTemplate(name: string, account: string): Promise<string> {
	const raw = await Bun.file(resolve(TEMPLATES, name)).text()
	return raw
		.replaceAll('{{ACCOUNT}}', () => account)
		.replaceAll('{{EMAIL_PROVIDER_NAMES}}', () => Object.keys(cloudflareEmailProviders).join('|'))
		.replaceAll(/^\{\{EMAIL_PROVIDER_VARIABLES\}\}$/gm, () => emailProviderVariablesList())
		.replaceAll(/^( *)# \{\{EMAIL_PROVIDER_ENV\}\}$/gm, (_line, indent: string) => emailProviderEnv(indent))
}

/** Each provider's variables, a credential from the Environment's secrets and the rest from its variables; `cloudflare-binding` has none. */
function emailProviderEnv(indent: string): string {
	return builtinEmailProviderVariables
		.map((variable) => `${indent}${variable.name}: \${{ ${variable.secret ? 'secrets' : 'vars'}.${variable.name} }}`)
		.join('\n')
}

/** The README's list: one line per provider, naming its variables and how each is stored. */
function emailProviderVariablesList(): string {
	return Object.entries(cloudflareEmailProviders)
		.map(([name, provider]) => {
			if (provider.variables.length === 0) return `- \`${name}\`: none; the deploy declares the Workers' \`send_email\` binding instead`
			const variables = provider.variables.map((variable) =>
				`\`${variable.name}\` (${variable.secret ? 'secret' : 'variable'}${variable.required ? '' : ', optional'})`
			)
			return `- \`${name}\`: ${variables.join(', ')}`
		})
		.join('\n')
}

/** Whether `init` states a jurisdiction in a repository that states none: a new installation's by default, any other's when asked. */
export const statesJurisdiction = (chosen: DataJurisdictionChoice | undefined, newInstallation: boolean): boolean =>
	chosen === undefined ? newInstallation : chosen !== 'none'

const isCommitted = async (dir: string, file: string): Promise<boolean> =>
	(await probe({ command: 'git', args: ['cat-file', '-e', `HEAD:${file}`], cwd: dir })) === 0

const isEdited = async (dir: string, file: string): Promise<boolean> =>
	(await probe({ command: 'git', args: ['diff', '--quiet', 'HEAD', '--', file], cwd: dir })) !== 0

/** Write the file at `rel` under `dir` with `content`, creating parent dirs as needed. */
async function writeFile(dir: string, rel: string, content: string): Promise<void> {
	await Bun.write(resolve(dir, rel), content)
}

/**
 * Materialize the CLI-owned files and the write-once source pin.
 *
 * Legacy two-repository pins need an operator-chosen merged-repository ref. Stop before writing anything
 * so a refresh cannot hide the migration requirement or delete operator-owned files.
 *
 * Answers what the repository's `data-jurisdiction.json` states, if it has one.
 */
export async function materializePlatformScaffold(
	dir: string,
	account: string,
	{ chosen, newInstallation, setting, exceptionsUntil }: JurisdictionStatement,
): Promise<DataJurisdictionSetting | undefined> {
	const legacyRefs = LEGACY_REF_FILES.filter((name) => existsSync(resolve(dir, name)))
	if (legacyRefs.length > 0) {
		throw new Error(
			`Legacy two-repository scaffold detected (${legacyRefs.join(', ')}). Choose the matching `
				+ 'contember/fabrika-platform commit or tag, write it to fabrika.ref, then remove the legacy '
				+ 'pin files manually and run `fabrika platform init --provider=cloudflare` again. '
				+ 'The CLI cannot infer the merged ref.',
		)
	}
	const statement = Bun.file(resolve(dir, DATA_JURISDICTION_FILE))
	let stated: DataJurisdictionSetting | undefined = await statement.exists() ? parseDataJurisdiction(await statement.text()) : undefined
	if (chosen !== undefined && stated !== undefined && (chosen === 'none' ? null : chosen) !== stated.jurisdiction) {
		throw new Error(
			`${DATA_JURISDICTION_FILE} of the repository already states \`${stated.jurisdiction}\`; change it there, in a commit of its own. `
				+ 'Before the first deploy you may delete the file instead',
		)
	}
	if (exceptionsUntil !== undefined && stated?.exceptions.some(({ until }) => until !== exceptionsUntil) === true) {
		throw new Error(
			`${DATA_JURISDICTION_FILE} of the repository already says when its exceptions end, and init does not change it; `
				+ `write ${exceptionsUntil} there, in a commit of its own, and leave --jurisdiction-exceptions-until out`,
		)
	}
	if (stated === undefined && statesJurisdiction(chosen, newInstallation)) {
		await writeFile(dir, DATA_JURISDICTION_FILE, `${JSON.stringify(setting, null, '\t')}\n`)
		stated = setting
	}
	await writeFile(dir, '.gitignore', await Bun.file(resolve(TEMPLATES, 'gitignore')).text())
	await writeFile(dir, 'README.md', await renderTemplate('README.md', account))
	await writeFile(dir, '.github/workflows/platform.yml', await renderTemplate('platform.yml', account))
	if (!existsSync(resolve(dir, 'fabrika.ref'))) {
		await writeFile(dir, 'fabrika.ref', await Bun.file(resolve(TEMPLATES, 'fabrika.ref')).text())
	}
	return stated
}

/**
 * Ensure `<org>/fabrika-platform` exists + carries the current scaffold. Returns the local checkout dir.
 * Requires `gh` authed with rights to create/admin the repo.
 */
export async function scaffoldPlatformRepo(input: ScaffoldInput, effects?: SidecarScaffoldEffects): Promise<ScaffoldResult> {
	const files = [...ALL_FILES]
	let stated: DataJurisdictionSetting | undefined
	const result = await scaffoldSidecarRepository({
		repo: input.repo,
		dir: input.dir,
		files,
		materialize: async (dir) => {
			if (!existsSync(resolve(dir, DATA_JURISDICTION_FILE)) && await isCommitted(dir, DATA_JURISDICTION_FILE)) {
				throw new Error(
					`${DATA_JURISDICTION_FILE} is deleted in ${dir}, and the deletion is not committed, so a deploy would still follow the file. `
						+ 'Commit and push the deletion, or restore the file, then run init again',
				)
			}
			stated = await materializePlatformScaffold(dir, input.account, input.dataJurisdiction)
			if (stated === undefined) return
			// Not committed yet, this run wrote it, or one that stopped before its commit. An edit of a committed one is the operator's to commit.
			if (!(await isCommitted(dir, DATA_JURISDICTION_FILE))) files.push(DATA_JURISDICTION_FILE)
			else if (await isEdited(dir, DATA_JURISDICTION_FILE)) {
				warn(`${DATA_JURISDICTION_FILE} in ${dir} has changes that are not committed; init leaves them, and the workflow does not see them.`)
			}
		},
	}, effects)
	return { ...result, ...(stated === undefined ? {} : { dataJurisdiction: stated }) }
}

/** Read the configured `fabrika.ref` (for display), or 'main' when absent. Used in the final summary. */
export async function readFabrikaRef(dir: string): Promise<string> {
	const file = Bun.file(resolve(dir, 'fabrika.ref'))
	if (!(await file.exists())) {
		return 'main'
	}
	return (await file.text()).trim() || 'main'
}
