import { builtinEmailProviderVariables } from '@fabrika/email/providers'
import { IAM_APP_ID, IAM_APP_SCHEMA } from '@fabrika/iam-contract'
import {
	AUTH_METHODS_SYNTAX,
	EMAIL_SIGN_IN_ENABLED_VARIABLE,
	EMAIL_SIGN_IN_HELP,
	MCP_CLIENTS_VARIABLE,
	refuseMcpClientsVariable,
} from '@fabrika/installation-init'
import type { InstallationCli, InstallationCommand } from '@fabrika/provider-contract/installation'
import { resolve } from 'node:path'
import { parseCloudflareArgs, platformComponents } from '../cli-args'
import { deployCloudflareConfig } from '../command'
import { printDeployResult } from '../deploy-result'
import { cloudflareEmailProviders } from '../email'
import { NAME_PREFIX_ENV, parseNamePrefix, platformNames } from '../platform-names'
import type { PlatformIamTarget } from '../provider'
import { defaultReconcileSchema } from '../schema'
import { adminCommand } from './admin'
import { installationDataJurisdiction } from './data-jurisdiction'
import { initCommand } from './init'
import { cloudflareMcpAuthoring } from './mcp-authoring'

const EMAIL_PROVIDERS = Object.keys(cloudflareEmailProviders).join(', ')
const EMAIL_PROVIDER_VARIABLES = builtinEmailProviderVariables.map((variable) => variable.name).join(', ')

const USAGE = `Cloudflare installation

Commands:
  fabrika platform init --provider=cloudflare <account> --console-host=<host> --operations-host=<host> --iam-host=<host>
      --auth-methods=<${AUTH_METHODS_SYNTAX}> --email-provider=<none|provider> [options] [--yes]
  fabrika platform plan --provider=cloudflare --runner-config=<path> --worker-config=<path> [--env=<env>]
  fabrika platform deploy --provider=cloudflare --runner-config=<path> --worker-config=<path> [--env=<env>]
  fabrika platform plan --provider=cloudflare --component-config=<path> [--env=<env>]
  fabrika platform deploy --provider=cloudflare --component-config=<path> [--env=<env>]
  fabrika platform admin --provider=cloudflare <account> --email=<you> --iam-host=<host> [--reissue]

init prompts for nothing. Every value is a flag or the environment variable beside it, flag first:
  --account-id=<id>             CLOUDFLARE_ACCOUNT_ID             required when the token acts on several accounts
  --repo=<owner>/<name>                                           default <account>/fabrika-platform
  --checkout=<dir>                                                default ./fabrika-platform-<account>, outside any git repository
  --console-host=<host>         FABRIKA_CONTROL_DOMAIN            the control plane's hostname
  --operations-host=<host>      OPERATIONS_HOSTNAME               the Operations ingest hostname
  --iam-host=<host>             FABRIKA_IAM_HOSTNAME              IAM's hostname; its issuer is https://<host>
  --name-prefix=<prefix>        FABRIKA_CLOUDFLARE_NAME_PREFIX    such as stg-: every resource name carries it, for a
                                                                  second installation in the same account; fixed once set
  --admins=<email,...>          FABRIKA_CONTROL_BOOTSTRAP_ADMINS  first admins for the escape hatch
  --auth-methods=<methods>      FABRIKA_IAM_OIDC_ENABLED + FABRIKA_IAM_PASSWORD_ENABLED, and optional
                                ${EMAIL_SIGN_IN_ENABLED_VARIABLE}: email needs an email provider
  --oidc-issuer=<url>           FABRIKA_IAM_OIDC_ISSUER           default https://accounts.google.com
  --oidc-client-id=<id>         FABRIKA_IAM_OIDC_CLIENT_ID        absent: a placeholder, human SSO login stays inert
  --human-email-domains=<d,...> FABRIKA_IAM_HUMAN_EMAIL_DOMAINS   who may self-provision at login
  --email-provider=<name>       FABRIKA_EMAIL_PROVIDER            none, or one of: ${EMAIL_PROVIDERS}
  --email-from=<sender>         FABRIKA_EMAIL_FROM                required with a provider
  --email-from-name=<name>      FABRIKA_EMAIL_FROM_NAME           the sender's display name, optional
  --data-jurisdiction=<eu|none>                                   eu keeps every store of the installation and its applications
                                                                  in the EU: writes data-jurisdiction.json to the repository.
                                                                  Default eu for a new repository; an existing one is left alone
  --jurisdiction-exceptions-until=<day>                           the last day of the exceptions written there with it, for
                                                                  Workers logs (they may lie outside the EU) and the mail
                                                                  provider; default a year from now. After it deploys are refused
${EMAIL_SIGN_IN_HELP}
init writes both every time and saves neither in the installer env file: a run that leaves one out sets its default.
Credentials come from the environment only: CLOUDFLARE_API_TOKEN, FABRIKA_IAM_OIDC_CLIENT_SECRET (a real
OIDC client). So does every variable of the mail provider, under its own name:
${EMAIL_PROVIDER_VARIABLES}. The account's installer env file resumes all of them.
FABRIKA_IAM_OIDC_REQUIRED_CLAIMS, from the environment only too, names the claims every OIDC sign-in's token must
carry, such as {"hd":"example.com"} for one Google organization.
The env file resumes the account id, the auth methods, the OIDC issuer, client id and required claims, every mail
setting, and every credential; the hosts, repository, checkout and admins are not saved. An empty flag
(such as --oidc-client-id=) counts as absent and falls back to that saved value; to return to the
placeholder client, remove FABRIKA_IAM_OIDC_CLIENT_ID and FABRIKA_IAM_OIDC_CLIENT_SECRET from the env file.
init confirms before it goes on with a token it could not verify ("Proceed anyway?"), creates or pushes the repository,
writes the Environment and triggers the workflow. --yes answers all of them yes; without it, init needs a
terminal.

The pair form deploys the executor then the control plane. The single-component form deploys exactly
one platform config (IAM, Operations) — the stages a pipeline runs before that pair exists. Both may
name a platform resource; \`fabrika app deploy\` may not.

plan and deploy read data-jurisdiction.json from the root of the workflow's checkout; elsewhere name it, as an absolute
path, in FABRIKA_DATA_JURISDICTION_FILE. A component deployed under one is refused without the file.

admin grants a mailbox the cross-app IAM admin role (inviting it when IAM does not know it), and issues
its password enrollment when it has none; the URL is printed once. Run it once IAM is deployed and before
closing the bootstrap-admin hatch: the hatch admits init's --admins without any grant, so closing it first
leaves the installation without an administrator. It reads FABRIKA_IAM_PROVISIONING_KEY from the account's
installer env file (or the environment); it has no flag.
  --email=<address>             FABRIKA_PLATFORM_ADMIN_EMAIL      the administrator's mailbox
  --iam-host=<host>             FABRIKA_IAM_HOSTNAME              IAM's hostname, as init named it
  --reissue                                                       replace an outstanding enrollment
`

/** IAM's origin and the provisioning key, when the stage names both; a component with a schema needs them. */
const platformIam = (): PlatformIamTarget | undefined => {
	const url = process.env['FABRIKA_IAM_ISSUER']
	const adminKey = process.env['FABRIKA_IAM_PROVISIONING_KEY']
	return url === undefined || url === '' || adminKey === undefined || adminKey === '' ? undefined : { url, adminKey }
}

const deployPlatform = async (argv: readonly string[], forceDryRun: boolean): Promise<void> => {
	const args = parseCloudflareArgs(['platform', 'deploy', ...argv, ...(forceDryRun ? ['--dry-run'] : [])])
	const env = args.env ?? 'prod'
	const stateNamespace = process.env['CLOUDFLARE_STATE_NAMESPACE']
	// Read once, before any component's config runs: every component of one deploy takes the same scheme.
	const names = platformNames(process.env)
	// Every name of the installation carries it, its state namespaces included; a malformed one stops the stage here.
	const namePrefix = parseNamePrefix(process.env[NAME_PREFIX_ENV])
	const iam = platformIam()
	// Refused before any component deploys, so the stage stops with nothing written.
	refuseMcpClientsVariable(process.env[MCP_CLIENTS_VARIABLE], MCP_CLIENTS_VARIABLE)
	// A malformed switch stops the stage too; each component's config reads it again (IAM's and the control plane's).
	cloudflareMcpAuthoring(process.env)
	const dataJurisdiction = installationDataJurisdiction(process.env)
	const rootCwd = process.cwd()
	for (const component of platformComponents(args)) {
		const absolute = resolve(rootCwd, component.configPath)
		const cwd = resolve(absolute, '..')
		process.chdir(cwd)
		try {
			console.info(`\n▸ ${component.label} → ${env}${args.dryRun ? ' (dry-run)' : ''}`)
			// This IS the platform deploying itself; an application deploy through the runner never gets this.
			const result = await deployCloudflareConfig({
				env,
				...(namePrefix === '' ? {} : { namePrefix }),
				configPath: absolute,
				cwd,
				dryRun: args.dryRun,
				platformResources: 'allow',
				...(component.codeUpdateDelay === undefined ? {} : { codeUpdateDelay: component.codeUpdateDelay }),
				...(iam === undefined ? {} : { platformIam: iam }),
				...(dataJurisdiction === undefined ? {} : { dataJurisdiction }),
				// An explicit namespace wins: a workflow scaffolded before the scheme existed names IAM's.
				...(stateNamespace === undefined || stateNamespace === '' ? {} : { stateNamespace }),
				stateNamespaces: names.stateNamespaces,
			})
			printDeployResult(result)
			if (result.status === 'failed') {
				throw new Error(`${component.label} deployment failed`)
			}
		} finally {
			process.chdir(rootCwd)
		}
	}
	// IAM's own vocabulary registers beside the console's (ADR-0058): its own stage cannot, its keys sync after it deploys.
	if (args.componentConfig === undefined || args.componentConfig === '') {
		await registerIamVocabulary(iam, args.dryRun)
	}
}

const registerIamVocabulary = async (iam: PlatformIamTarget | undefined, dryRun: boolean): Promise<void> => {
	if (dryRun) {
		console.info(`would reconcile \`${IAM_APP_ID}\`'s own vocabulary with IAM`)
		return
	}
	if (iam === undefined) {
		throw new Error(`registering \`${IAM_APP_ID}\`'s vocabulary needs FABRIKA_IAM_ISSUER and FABRIKA_IAM_PROVISIONING_KEY`)
	}
	await defaultReconcileSchema({ url: iam.url, app: IAM_APP_ID, schema: IAM_APP_SCHEMA, adminKey: iam.adminKey, signal: new AbortController().signal })
	console.info(`${IAM_APP_ID}: vocabulary reconciled`)
}

const run = async (command: InstallationCommand, argv: readonly string[]): Promise<void> => {
	if (command === 'init') {
		await initCommand(argv)
		return
	}
	if (command === 'admin') {
		await adminCommand(argv)
		return
	}
	if (command !== 'plan' && command !== 'deploy') {
		// The router already filters on `commands`, so this is unreachable today — and it is the branch that
		// keeps it unreachable: without it, a command added to the contract later falls through to a deploy.
		throw new Error(`Cloudflare installation does not support \`platform ${command}\``)
	}
	await deployPlatform(argv, command === 'plan')
}

export const cloudflareInstallationCli: InstallationCli = {
	provider: 'cloudflare',
	holdsDataJurisdiction: true,
	commands: ['init', 'plan', 'deploy', 'admin'],
	usage: USAGE,
	run,
}
