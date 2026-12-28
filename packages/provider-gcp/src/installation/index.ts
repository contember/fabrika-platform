// The Google Cloud installation's commands (`fabrika platform <command> --provider=gcp`), which the CLI loads from
// `@fabrika/provider-gcp/installation` through the open installation contract. `guide` prints the procedure and calls
// nothing. `install` and `upgrade` act on a project whose infrastructure the operator made with the OpenTofu module, with
// their own sign-in (`run.ts`), `admin` reads the installation's credentials with it and calls IAM (`admin.ts`), and `init`
// makes the sidecar repository whose workflow upgrades from then on (`init.ts`).

import {
	AUTH_METHODS_SYNTAX,
	checkedOutRelease,
	configureEnvironment,
	confirmations,
	EMAIL_SIGN_IN_HELP,
	ghRepoExists,
	githubRepositoryIds,
	scaffoldSidecarRepository,
	setGithubSubjectClaims,
	triggerPlatformWorkflow,
} from '@fabrika/installation-init'
import type { InstallationCli, InstallationCommand } from '@fabrika/provider-contract/installation'
import { fileURLToPath } from 'node:url'
import { parseGcpAdminArgs, runGcpAdmin } from './admin'
import { type GcpCoordinates, readGcpCoordinates } from './coordinates'
import { parseGcpInitArgs, runGcpInit } from './init'
import { parseGcpPlatformArgs } from './options'
import { runGcpPlatform } from './run'

const USAGE = `Google Cloud installation (under construction: never run against a project, and not yet a whole installation)

New here, or an agent? Run \`fabrika platform guide --provider=gcp\` first.

Commands:
  fabrika platform guide --provider=gcp
  fabrika platform install --provider=gcp --coordinates=<file> --base-image=<image@sha256:...> --environment=<name>
                         --iam-host=<host> --control-host=<host> --operations-host=<host> [options]
  fabrika platform upgrade --provider=gcp --coordinates=<file> --base-image=<image@sha256:...>
                         [--mcp-authoring=<on|off>] [--yes]
  fabrika platform admin --provider=gcp --coordinates=<file> --email=<address> [--reissue]
  fabrika platform init --provider=gcp --coordinates=<file> --base-image=<image@sha256:...> --repo=<owner>/<name>
                         --tag=<vX.Y.Z> [--checkout=<path>] [--yes]

\`install\` brings the platform up in a project where the OpenTofu module was applied, or goes on with an install that
stopped; run over an installation, it changes the choices named below and keeps the platform's keys. \`upgrade\` brings an
installation to the release checked out. Both build the commit of the checkout they run from, which must be clean, and act
with your own sign-in of the Google Cloud CLI (\`gcloud auth login\`). They check first what they can without changing
anything, and ask once before they change something; --yes answers yes for a run nobody watches.
  --coordinates              FABRIKA_GCP_COORDINATES                 the file \`tofu output -json\` was saved in
  --base-image               FABRIKA_GCP_BASE_IMAGE                  the Bun image applications are built from
  --environment              FABRIKA_PLATFORM_ENVIRONMENT            the installation's name for itself: production
  --iam-host, --control-host, --operations-host
                             FABRIKA_PLATFORM_IAM_HOST, _CONTROL_HOST, _OPERATIONS_HOST
  --mcp-authoring            FABRIKA_PLATFORM_MCP_AUTHORING          an install's off unless named; an upgrade keeps it
An install alone also takes --auth-methods=<${AUTH_METHODS_SYNTAX}> (password unless named), --oidc-issuer and
--oidc-client-id with FABRIKA_IAM_OIDC_CLIENT_SECRET (and FABRIKA_IAM_OIDC_REQUIRED_CLAIMS, optional) in the environment, and --email-provider, --email-from and
--email-from-name with the provider's own variables. An upgrade keeps all of these, the hosts and the environment's name.
An install run over an earlier one that required claims is refused when it names none, --yes or not;
--remove-oidc-required-claims says that they go.
${EMAIL_SIGN_IN_HELP}

\`admin\` registers the console and IAM's own vocabulary with the installation's IAM, as \`install\` and \`upgrade\` do too
once the hosts have their certificates, and admits the first administrator. It asks nothing, and a second run admits
nobody twice.
  --email                    FABRIKA_PLATFORM_ADMIN_EMAIL            the administrator's mailbox
  --reissue                                                          replace an enrollment that is still outstanding
Where no mail service is set it prints the enrollment URL once, alone on stdout. The URL sets the first password.

\`init\` makes the sidecar repository of an installation that exists: a private repository whose workflow upgrades it at
the tag \`fabrika.ref\` pins, signed in through GitHub's OIDC tokens with no key stored. It needs your Google sign-in, with
the right to change who may use a service account of the project, and \`gh\` signed in. It asks before each step that leaves
this machine; run again it refreshes the workflow and who is let in, and keeps the pin. With --yes the first run starts at
once, before anyone could add a required reviewer.
  --repo                     FABRIKA_GCP_SIDECAR_REPO                the sidecar repository, created when it is missing
  --tag                      FABRIKA_PLATFORM_TAG                    the published release a new sidecar pins
  --checkout                                                         its local checkout, outside any other repository;
                                                                     ./fabrika-gcp-<name> unless named
`

const COMMANDS: readonly InstallationCommand[] = ['install', 'upgrade', 'admin', 'init', 'guide']

/** The operator's guide of this release, shipped beside this module. */
export const readGcpInstallationGuide = (): Promise<string> => Bun.file(fileURLToPath(new URL('./guide.md', import.meta.url))).text()

/** The installation's coordinates from the file the module's outputs were saved in. */
export async function readGcpCoordinatesFile(path: string): Promise<GcpCoordinates> {
	const file = Bun.file(path)
	if (!(await file.exists())) throw new Error(`gcp: there is no file of the module's outputs at ${path}`)
	return readGcpCoordinates(await file.text())
}

async function runPlatform(kind: 'install' | 'upgrade', argv: readonly string[]): Promise<void> {
	const options = parseGcpPlatformArgs(kind, argv, process.env)
	const log = (line: string): void => console.info(line)
	await runGcpPlatform({
		options,
		coordinates: await readGcpCoordinatesFile(options.coordinatesFile),
		release: await checkedOutRelease('gcp'),
		confirmations: confirmations(options.unattended, process.stdin, log, `${kind}s the platform in a Google Cloud project`),
		log,
	})
}

export const installationCli: InstallationCli = {
	provider: 'gcp',
	commands: COMMANDS,
	usage: USAGE,
	async run(command, argv) {
		if (command === 'guide') {
			if (argv.length > 0) throw new Error('The Google Cloud guide takes no arguments')
			process.stdout.write(await readGcpInstallationGuide())
			return
		}
		if (command === 'install' || command === 'upgrade') {
			await runPlatform(command, argv)
			return
		}
		if (command === 'admin') {
			const options = parseGcpAdminArgs(argv, process.env)
			await runGcpAdmin({
				options,
				coordinates: await readGcpCoordinatesFile(options.coordinatesFile),
				// The run's lines go to stderr, so stdout holds the enrollment URL alone and can be piped into a secret store.
				log: (line) => console.error(line),
				print: (line) => process.stdout.write(`${line}\n`),
			})
			return
		}
		if (command === 'init') {
			const options = parseGcpInitArgs(argv, process.env)
			const log = (line: string): void => console.info(line)
			await runGcpInit({
				options,
				coordinates: await readGcpCoordinatesFile(options.coordinatesFile),
				github: {
					repositoryExists: (repo) => ghRepoExists(repo),
					scaffold: (input) => scaffoldSidecarRepository(input),
					repositoryIds: githubRepositoryIds,
					setSubjectClaims: setGithubSubjectClaims,
					configureEnvironment: (config) => configureEnvironment(config),
					triggerWorkflow: (repo) => triggerPlatformWorkflow(repo),
				},
				confirmations: confirmations(
					options.unattended,
					process.stdin,
					log,
					"creates or pushes the sidecar repository, lets its workflow sign in as the deployer and writes the sidecar's GitHub Environment",
				),
				log,
				action: (title, lines) => log(`\n${title}\n${lines.map((line) => `  ${line}`).join('\n')}\n`),
			})
			return
		}
		throw new Error(`The Google Cloud installation does not offer \`${command}\` yet`)
	},
}
