// The AWS installation's commands (`fabrika platform <command> --provider=aws`), which the CLI loads from
// `@fabrika/provider-aws/installation` through the open installation contract.

import {
	AUTH_METHODS_SYNTAX,
	configureEnvironment,
	confirmations,
	describeArgument,
	EMAIL_SIGN_IN_HELP,
	ghRepoExists,
	githubRepositoryIds,
	registerPlatformApp,
	scaffoldSidecarRepository,
	setGithubSubjectClaims,
	triggerPlatformWorkflow,
	UNATTENDED_FLAG,
} from '@fabrika/installation-init'
import type { InstallationCli, InstallationCommand } from '@fabrika/provider-contract/installation'
import { fileURLToPath } from 'node:url'
import { awsAdmitFirstAdministrator, parseAwsAdminArgs, runAwsAdmin } from './admin'
import { consoleAction, parseAwsInitArgs, runAwsInit } from './init'
import { parseAwsInstallArgs, parseAwsUpgradeArgs } from './options'
import { parseAwsRestoreArgs, runAwsRestore } from './restore'
import { awsPlatformClients, awsRestoreClients, environmentCredentials, runAwsPlatform } from './run'

const USAGE = `AWS installation (under construction: not yet run against an account)

New here, or an agent? Run \`fabrika platform guide --provider=aws\` first: the whole bring-up in order.

Commands:
  fabrika platform guide   --provider=aws
  fabrika platform install --provider=aws [options]
  fabrika platform upgrade --provider=aws [options]
  fabrika platform admin   --provider=aws --account-id=<12 digits> --region=<region> --email=<address> [--reissue]
  fabrika platform init    --provider=aws --account-id=<12 digits> --region=<region> --repo=<owner/name>
                           --tag=<published tag> --base-image=<image@sha256:...> [--checkout=<dir>] [--yes]
  fabrika platform restore --provider=aws --account-id=<12 digits> --region=<region> --to=<latest|ISO 8601 time> [--yes]

\`install\` makes an installation in an AWS account and region that holds none, or finishes one that stopped
before its services were created; \`upgrade\` moves an existing one to a release, and finishes an install that
stopped after. Both check first that the credentials are the named account's. An install names every choice
below and records them in the account; an upgrade takes every choice it does not name from that record, refuses a
changed network range, host or environment name, and names a changed certificate, MCP switch, retention, database
setting, task count or versioning before it asks. Each asks once before it writes anything; ${UNATTENDED_FLAG} answers yes for a run nobody watches.

Certificates: an install takes, for a host it names no certificate for, the account's certificate of exactly that
host, or asks and requests one (ACM, validated by DNS). Until every one is issued it prints the DNS records to add
and stops; run it again once ACM has issued them. A named certificate must be this account's and region's, of exactly its host,
and issued. An upgrade requests none.

Both (each also from the variable beside it):
  --account-id=<12 digits>          FABRIKA_AWS_ACCOUNT_ID
  --region=<region>                 FABRIKA_AWS_REGION
  --commit=<40 hex>                 the release's commit (FABRIKA_PLATFORM_COMMIT)
  --repository=<owner/name>         contember/fabrika-platform unless named
  --base-image=<image@sha256:...>   the Bun image applications build from (FABRIKA_AWS_BASE_IMAGE)
  ${UNATTENDED_FLAG}

The installation's choices (an install names each but the certificates; an upgrade only what it changes):
  --iam-host, --control-host, --operations-host=<host>
                                    FABRIKA_PLATFORM_IAM_HOST, _CONTROL_HOST, _OPERATIONS_HOST
  --iam-certificate, --control-certificate, --operations-certificate=<ACM ARN>
                                    FABRIKA_AWS_IAM_CERTIFICATE, _CONTROL_CERTIFICATE, _OPERATIONS_CERTIFICATE
  --apps-host=<host> --apps-certificate=<ACM ARN>
                                    the applications' listener's default (FABRIKA_AWS_APPS_HOST, _APPS_CERTIFICATE)
  --apps-vpc-cidr, --platform-vpc-cidr=<a /16>
                                    an install's 10.80.0.0/16 and 10.81.0.0/16 unless named
  --environment=<name>              FABRIKA_PLATFORM_ENVIRONMENT
  --mcp-authoring=<on|off>          an install's off unless named
  --ses-identity=<domain|address|none>
                                    the SES identity IAM and Control may send as (FABRIKA_AWS_SES_IDENTITY); an
                                    install's the sender's domain with --email-provider=ses on the task role
  --iam-auth-log-retention-days=<days>
                                    IAM's sign-in log (FABRIKA_IAM_AUTH_LOG_RETENTION_DAYS); an install's 30 unless named
  --iam-audit-retention-days=<days|forever>
                                    IAM's audit events (FABRIKA_IAM_AUDIT_RETENTION_DAYS); an install's forever unless named
  --log-retention-days=<days>       every CloudWatch log group, one of CloudWatch Logs' retentions
                                    (FABRIKA_AWS_LOG_RETENTION_DAYS); an install's 30 unless named
  --database-multi-az=<on|off>      a standby in a second zone (FABRIKA_AWS_DATABASE_MULTI_AZ); an install's off unless named
  --database-backup-days=<1-35>     the database's backups (FABRIKA_AWS_DATABASE_BACKUP_DAYS); an install's 7 unless named
  --database-backup-copy-region=<region|none>
                                    a second region the backups are replicated to
                                    (FABRIKA_AWS_DATABASE_BACKUP_COPY_REGION); an install's none unless named
  --platform-tasks=<1-4>            tasks per platform service (FABRIKA_AWS_PLATFORM_TASKS); an install's 1 unless named
  --bucket-versioning=<on|off>      the run logs' and Operations' buckets (FABRIKA_AWS_BUCKET_VERSIONING); an install's
                                    off unless named
  --aws-backup=<on|off>             daily AWS Backup of the database into a locked vault, copied to a second region
                                    (FABRIKA_AWS_BACKUP); off unless named; an upgrade never turns it off
  --aws-backup-copy-region=<region> the copy's region, required with --aws-backup=on (FABRIKA_AWS_BACKUP_COPY_REGION)
  --aws-backup-days=<7-3650>        each backup's and copy's retention, the lock's bounds (FABRIKA_AWS_BACKUP_DAYS); 35
                                    unless named
  --aws-backup-lock=<governance|compliance>
                                    the Vault Lock's mode (FABRIKA_AWS_BACKUP_LOCK); governance unless named. COMPLIANCE
                                    IS IRREVERSIBLE: 7 days after it is set nobody, not the root user nor AWS, can lift
                                    it, delete a backup before its days end or change the days; you pay for every backup
                                    until then. The run asks before it sets it
  --audit-bucket-retention-days=<1-36500|off>
                                    an S3 bucket under Object Lock (compliance mode) IAM exports its audit records to,
                                    keeping each object that many days (FABRIKA_AWS_AUDIT_BUCKET_RETENTION_DAYS); off
                                    unless named, and never off again once made
  --cloudtrail=<on|off>             a CloudTrail trail of the installation's own, every management event in every region
                                    (FABRIKA_AWS_CLOUDTRAIL); required by an install, no default: on where the account
                                    and its organization keep no trail (a dedicated account: the first trail is free),
                                    off where one already records the account (a second copy is charged per event).
  --platform-balancer=<own|both|shared>
                                    where the platform's hosts are served (FABRIKA_AWS_PLATFORM_BALANCER): shared, the
                                    applications' balancer, the default of an install; own, a balancer of its own; both,
                                    the migration from own to shared (ADR-0095)
                                    An earlier install keeps the trail it has

Install only: --auth-methods=<${AUTH_METHODS_SYNTAX}> (password unless named), --oidc-issuer and
--oidc-client-id with FABRIKA_IAM_OIDC_CLIENT_SECRET (and FABRIKA_IAM_OIDC_REQUIRED_CLAIMS, optional) in the environment, and --email-provider,
--email-from, --email-from-name with the provider's own variables.
${EMAIL_SIGN_IN_HELP}

\`admin\` comes last, once the hosts point at the platform's balancer: it registers the console and IAM's vocabulary
with IAM and admits the first administrator (FABRIKA_PLATFORM_ADMIN_EMAIL for --email). IAM's provisioning key is read
from the installation itself, never given. An enrollment URL it prints is a credential: printed once, stored nowhere.

\`init\` makes the sidecar repository whose GitHub workflow upgrades the installation from then on: the workflow,
the deployer role it takes through GitHub's OIDC provider (no key stored anywhere), and the GitHub Environment,
named after the installation's environment, with the role's ARN, the account, the region and the base image. It
needs \`gh\` signed in with rights to create the repository. Add a required reviewer to that Environment, so a person
approves every upgrade: init prints the command. Each step asks first.

\`restore\` brings the installation's database back to its state at --to (FABRIKA_AWS_RESTORE_TO: \`latest\`, or a
time with its offset, 2026-12-01T10:15:00Z) and serves IAM, Control and Operations from it. RDS restores a copy, the
copy takes the database instance's identifier (so no endpoint, stack output or parameter changes), and the three
services are redeployed. The replaced instance is kept, deletion-protected, with everything written after that time.
Run the same command again, with the same --to, to resume one that stopped. The procedure, the check and the times:
docs/reference/restoring-on-aws.md in the release's repository.

Credentials: the operator's own, as \`aws configure export-credentials --format env\` prints them
(AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN). They are never logged.
`

const COMMANDS: readonly InstallationCommand[] = ['install', 'upgrade', 'admin', 'init', 'restore', 'guide']

/** The operator's guide of this release, shipped beside this module. */
export const readAwsInstallationGuide = (): Promise<string> => Bun.file(fileURLToPath(new URL('./guide.md', import.meta.url))).text()

/** Waits `ms`, or rejects once `signal` aborts. */
const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
	new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(signal.reason)
			return
		}
		const stop = (): void => {
			clearTimeout(timer)
			reject(signal.reason)
		}
		const timer = setTimeout(() => {
			signal.removeEventListener('abort', stop)
			resolve()
		}, ms)
		signal.addEventListener('abort', stop, { once: true })
	})

const runPlatform = async (kind: 'install' | 'upgrade', argv: readonly string[]): Promise<void> => {
	const log = (line: string): void => console.info(line)
	const shared = (options: { readonly accountId: string; readonly region: string; readonly unattended: boolean }) => ({
		clients: awsPlatformClients(options, environmentCredentials(process.env)),
		confirmations: confirmations(options.unattended, process.stdin, log, `${kind}s the platform in an AWS account`),
		signal: new AbortController().signal,
		sleep,
		log,
	})
	if (kind === 'install') {
		const options = parseAwsInstallArgs(argv, process.env)
		await runAwsPlatform({ kind, options, ...shared(options) })
		return
	}
	const options = parseAwsUpgradeArgs(argv, process.env)
	await runAwsPlatform({ kind, options, ...shared(options) })
}

export const installationCli: InstallationCli = {
	provider: 'aws',
	commands: COMMANDS,
	usage: USAGE,
	async run(command, argv) {
		if (command === 'guide') {
			if (argv.length > 0) throw new Error(`Unexpected AWS guide arguments: ${argv.map(describeArgument).join(' ')}`)
			console.info(await readAwsInstallationGuide())
			return
		}
		if (command === 'install' || command === 'upgrade') {
			await runPlatform(command, argv)
			return
		}
		if (command === 'init') {
			const options = parseAwsInitArgs(argv, process.env)
			const clients = awsPlatformClients(options, environmentCredentials(process.env))
			const log = (line: string): void => console.info(line)
			await runAwsInit({
				options,
				sts: clients.sts,
				cloudFormation: clients.cloudFormation,
				secrets: clients.secrets,
				iam: clients.githubIdentity,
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
					"creates or pushes the sidecar repository, applies the deployer role and writes the sidecar's GitHub Environment",
				),
				signal: new AbortController().signal,
				sleep,
				log,
				action: consoleAction,
			})
			return
		}
		if (command === 'restore') {
			const options = parseAwsRestoreArgs(argv, process.env)
			const credentials = environmentCredentials(process.env)
			const clients = awsPlatformClients(options, credentials)
			const log = (line: string): void => console.info(line)
			await runAwsRestore({
				options,
				sts: clients.sts,
				...awsRestoreClients(options, credentials),
				tasks: clients.tasks,
				confirmations: confirmations(options.unattended, process.stdin, log, "replaces the installation's database with a restored copy"),
				signal: new AbortController().signal,
				sleep,
				log,
			})
			return
		}
		if (command === 'admin') {
			const options = parseAwsAdminArgs(argv, process.env)
			const clients = awsPlatformClients(options, environmentCredentials(process.env))
			await runAwsAdmin({
				options,
				sts: clients.sts,
				secrets: clients.secrets,
				reconcile: registerPlatformApp,
				admit: awsAdmitFirstAdministrator,
				signal: new AbortController().signal,
				log: (line) => console.info(line),
				// The enrollment URL, on a line of its own; the run's lines are on stdout too.
				print: (line) => process.stdout.write(`${line}\n`),
			})
			return
		}
		throw new Error(`the AWS installation does not support \`platform ${command}\`\n\n${USAGE}`)
	},
}
