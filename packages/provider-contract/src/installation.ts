/**
 * The platform commands a provider MAY offer. Every one of them is optional — a provider declares the
 * subset it implements and the CLI prints its usage for anything else.
 *
 * `install` is the newest and the narrowest in support: it BRINGS UP an installation that does not
 * exist yet, generating and placing every credential it needs. Only Zerops declares it, because only
 * there is a from-scratch bring-up a sequence of API calls; on Cloudflare the same ground is covered by
 * `init` plus the workflow it scaffolds.
 *
 * `admin` admits the FIRST HUMAN to an installation that already runs. It is a verb of its own rather
 * than a step of `install`, because it is the one command that is useful long after the bring-up: an
 * installation whose only administrator left needs it, and a bring-up that got as far as the console
 * does not need to be repeated to use it.
 *
 * `upgrade` rolls a RUNNING installation onto a newer published fabrika release. It is separate from
 * `deploy` because the two run in different places: `deploy` runs inside the operator's own pipeline
 * and brings an installation to the checkout it was handed, while `upgrade` runs on the operator's
 * machine and moves the pin that pipeline reads. A provider whose operator edits no pin does not
 * declare it.
 *
 * `restore` brings a RUNNING installation's platform database back to a past time and serves the
 * platform from it. Only a provider whose database restores into a new resource declares it (AWS).
 *
 * `guide` prints the operator's procedure for the whole bring-up, with the traps the per-command usage
 * cannot show. It ships with the provider package, so an agent reads the guide of the release it runs.
 */
export type InstallationCommand = 'init' | 'install' | 'plan' | 'deploy' | 'admin' | 'upgrade' | 'restore' | 'guide'

export const isInstallationCommand = (value: unknown): value is InstallationCommand =>
	value === 'init'
	|| value === 'install'
	|| value === 'plan'
	|| value === 'deploy'
	|| value === 'admin'
	|| value === 'upgrade'
	|| value === 'restore'
	|| value === 'guide'

/** The file in an installation's own repository that states where its data may lie (ADR-0113). */
export const DATA_JURISDICTION_FILE = 'data-jurisdiction.json'

/** Names the file for a run outside GitHub Actions, as an absolute path. */
export const DATA_JURISDICTION_FILE_ENV = 'FABRIKA_DATA_JURISDICTION_FILE'

/**
 * Where a platform command looks for the file: the path the operator named, else the root of the workflow's checkout, which
 * GitHub Actions names itself, so a workflow generated before the file existed finds it too. Undefined elsewhere.
 */
export const dataJurisdictionFile = (
	env: Readonly<Record<string, string | undefined>>,
): { readonly path: string; readonly named: boolean } | undefined => {
	const path = env[DATA_JURISDICTION_FILE_ENV]
	if (path !== undefined && path !== '') {
		if (!path.startsWith('/')) throw new Error(`${DATA_JURISDICTION_FILE_ENV} must be an absolute path`)
		return { path, named: true }
	}
	const workspace = env['GITHUB_WORKSPACE']
	return workspace === undefined || workspace === '' ? undefined : { path: `${workspace}/${DATA_JURISDICTION_FILE}`, named: false }
}

export interface InstallationCli {
	readonly provider: string
	/** The provider holds an installation to its data jurisdiction. Without it the CLI refuses every command beside the file. */
	readonly holdsDataJurisdiction?: true
	readonly commands: readonly InstallationCommand[]
	readonly usage: string
	run(command: InstallationCommand, argv: readonly string[]): Promise<void>
}

export interface InstallationCliModule {
	readonly installationCli: InstallationCli
}

export const isInstallationCli = (value: unknown): value is InstallationCli =>
	typeof value === 'object'
	&& value !== null
	&& 'provider' in value
	&& typeof value.provider === 'string'
	&& value.provider.trim() !== ''
	&& 'commands' in value
	&& Array.isArray(value.commands)
	&& value.commands.length > 0
	&& value.commands.every(isInstallationCommand)
	&& new Set(value.commands).size === value.commands.length
	&& 'usage' in value
	&& typeof value.usage === 'string'
	&& 'run' in value
	&& typeof value.run === 'function'

export const supportsInstallationCommand = (installation: InstallationCli, command: InstallationCommand): boolean =>
	installation.commands.some((supported) => supported === command)

export const installationCliFromModule = (value: unknown, expectedProvider?: string): InstallationCli => {
	if (typeof value !== 'object' || value === null || !('installationCli' in value) || !isInstallationCli(value.installationCli)) {
		throw new Error('Installation package must export a valid `installationCli`')
	}
	if (expectedProvider !== undefined && value.installationCli.provider !== expectedProvider) {
		throw new Error(
			`Installation package provides "${value.installationCli.provider}", expected "${expectedProvider}"`,
		)
	}
	return value.installationCli
}
