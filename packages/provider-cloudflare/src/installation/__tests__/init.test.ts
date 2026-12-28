import type { EnvironmentConfig } from '@fabrika/installation-init'
import { afterAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DataJurisdictionSetting } from '../../data-jurisdiction'
import { envPath, openEnvFile, parseEnvFile } from '../envfile'
import { type InitCollaborators, runInit } from '../init'
import {
	type InitInput,
	parseInitAccount,
	parseInitArgs,
	PLACEHOLDER_OIDC_CLIENT_ID,
	PLACEHOLDER_OIDC_CLIENT_SECRET,
	rerunCommand,
} from '../init-options'
import type { ScaffoldInput } from '../scaffold'

const API_TOKEN = 'cf-api-token-value-that-must-never-be-printed'
const CREDENTIALS = { CLOUDFLARE_API_TOKEN: API_TOKEN }
const REQUIRED = [
	'acme',
	'--console-host=fabrika.example.com',
	'--operations-host=errors.example.com',
	'--iam-host=iam.example.com',
	'--auth-methods=password',
	'--email-provider=none',
]
/** Outside any repository, so the default checkout is accepted. */
const CWD = mkdtempSync(join(tmpdir(), 'cloudflare-init-'))
afterAll(() => rm(CWD, { recursive: true, force: true }))

/** `REQUIRED` with one flag's value replaced. */
const required = (...replacements: string[]): string[] => [
	...REQUIRED.filter((arg) => !replacements.some((replacement) => arg.split('=')[0] === replacement.split('=')[0])),
	...replacements,
]

/** The message a refused call throws. */
const refusal = (run: () => unknown): string => {
	try {
		run()
	} catch (error) {
		return error instanceof Error ? error.message : String(error)
	}
	throw new Error('expected a refusal')
}

const parse = (argv: readonly string[], env: Record<string, string | undefined> = CREDENTIALS): InitInput => parseInitArgs(argv, env, CWD)

describe('Cloudflare init arguments', () => {
	test('the required surface parses with defaults for the repository and the checkout', () => {
		const input = parse([...REQUIRED, '--yes'])

		expect(input).toEqual({
			account: 'acme',
			apiToken: API_TOKEN,
			repo: 'acme/fabrika-platform',
			checkout: join(CWD, 'fabrika-platform-acme'),
			hosts: { control: 'fabrika.example.com', operations: 'errors.example.com', iam: 'iam.example.com' },
			namePrefix: '',
			passwordEnabled: true,
			email: { kind: 'none' },
			bootstrapAdmins: [],
			unattended: true,
		})
	})

	test('every value may come from the variable beside its flag, and a flag beats it', () => {
		const env = {
			...CREDENTIALS,
			CLOUDFLARE_ACCOUNT_ID: 'env-account',
			FABRIKA_CONTROL_DOMAIN: 'fabrika.env.example',
			OPERATIONS_HOSTNAME: 'errors.env.example',
			FABRIKA_IAM_HOSTNAME: 'iam.env.example',
			FABRIKA_IAM_OIDC_ENABLED: 'false',
			FABRIKA_IAM_PASSWORD_ENABLED: 'true',
			FABRIKA_EMAIL_PROVIDER: 'none',
			FABRIKA_CONTROL_BOOTSTRAP_ADMINS: '["ops@example.com"]',
		}
		const fromEnv = parse(['acme'], env)
		expect(fromEnv.accountId).toBe('env-account')
		expect(fromEnv.hosts).toEqual({ control: 'fabrika.env.example', operations: 'errors.env.example', iam: 'iam.env.example' })
		expect(fromEnv.bootstrapAdmins).toEqual(['ops@example.com'])

		const flagged = parse(['acme', '--account-id=flag-account', '--console-host=fabrika.flag.example', '--admins=a@example.com, b@example.com'], env)
		expect(flagged.accountId).toBe('flag-account')
		expect(flagged.hosts.control).toBe('fabrika.flag.example')
		expect(flagged.bootstrapAdmins).toEqual(['a@example.com', 'b@example.com'])
	})

	test('a missing required value names both the flag and the variable', () => {
		const withoutConsole = REQUIRED.filter((arg) => !arg.startsWith('--console-host'))
		expect(() => parse(withoutConsole)).toThrow('--console-host=<value> or FABRIKA_CONTROL_DOMAIN is required')
		const withoutEmail = REQUIRED.filter((arg) => !arg.startsWith('--email-provider'))
		expect(() => parse(withoutEmail)).toThrow('--email-provider=<value> or FABRIKA_EMAIL_PROVIDER is required')
		const withoutAuth = REQUIRED.filter((arg) => !arg.startsWith('--auth-methods'))
		expect(() => parse(withoutAuth)).toThrow('--auth-methods=<oidc|password|oidc,password[,email]> or FABRIKA_IAM_OIDC_ENABLED')
	})

	test('credentials come from the environment only', () => {
		expect(() => parse(REQUIRED, {})).toThrow('CLOUDFLARE_API_TOKEN is required')
		const refused = refusal(() => parse([...REQUIRED, `--api-token=${API_TOKEN}`]))
		expect(refused).toContain('unexpected argument `--api-token` (its value is not shown). Credentials are read from the environment and have no flag')
		expect(refused).not.toContain(API_TOKEN)
	})

	test('a named Operations key that is too short is refused here, before anything is written', () => {
		expect(() => parse(REQUIRED, { ...CREDENTIALS, OPERATIONS_SYNC_KEY: 'short' })).toThrow('OPERATIONS_SYNC_KEY must be at least 32 characters.')
	})

	test('unknown, valueless and repeated flags and a second account are refused', () => {
		expect(() => parse([...REQUIRED, '--domain=x'])).toThrow('unexpected argument `--domain` (its value is not shown)')
		expect(() => parse([...REQUIRED, '--repo'])).toThrow('unexpected argument `--repo`')
		expect(() => parse([...REQUIRED, '--repo=a/b', '--repo=c/d'])).toThrow('--repo was given more than once')
		const second = refusal(() => parse([...REQUIRED, 'second-account-value']))
		expect(second).toContain('unexpected second positional argument (its value is not shown): name ONE account')
		expect(second).not.toContain('second-account-value')
		expect(() => parseInitAccount(['--yes'])).toThrow('requires an account name')
	})

	test('hosts are bare hostnames and the repository is owner/name', () => {
		expect(() => parse(required('--iam-host=https://iam.example.com'))).toThrow('must be a bare hostname')
		expect(() => parse(required('--iam-host=iam.example.com/path'))).toThrow('must be a bare hostname')
		expect(() => parse(required('--iam-host=iam.example.com:8443'))).toThrow('must be a bare hostname')
		expect(() => parse([...REQUIRED, '--repo=no-owner'])).toThrow('is not a <owner>/<name> repository')
	})

	test('auth methods are an enumerated selection, or the resumed pair of switches', () => {
		expect(parse(required('--auth-methods=oidc,password')).oidc).toBeDefined()
		expect(parse(required('--auth-methods=oidc,password')).passwordEnabled).toBe(true)
		expect(() => parse(required('--auth-methods=sso'))).toThrow('--auth-methods takes oidc, password, or oidc,password')
		const withoutAuth = REQUIRED.filter((arg) => !arg.startsWith('--auth-methods'))
		expect(() => parse(withoutAuth, { ...CREDENTIALS, FABRIKA_IAM_OIDC_ENABLED: 'true' })).toThrow('must be configured together')
		expect(() => parse(withoutAuth, { ...CREDENTIALS, FABRIKA_IAM_OIDC_ENABLED: 'false', FABRIKA_IAM_PASSWORD_ENABLED: 'false' }))
			.toThrow('At least one IAM authentication method must be enabled')
	})

	test('signing in by e-mail stands beside another method, with a provider for its mail, and the repeated command keeps it', () => {
		expect(() => parse(required('--auth-methods=password,email'))).toThrow('needs an email provider')
		expect(() => parse(required('--auth-methods=email'))).toThrow('does not stand alone')
		const withMail = [...required('--auth-methods=password,email', '--email-provider=resend'), '--email-from=auth@example.com']
		const input = parse(withMail, { ...CREDENTIALS, FABRIKA_EMAIL_RESEND_API_KEY: 're_key' })
		expect(input.emailSignIn).toEqual({ audience: 'external', sessionDays: 90 })
		expect(rerunCommand(input, 'cf-account')).toContain('--auth-methods=password,email ')
		// They have no flag, so the command carries them in front.
		expect(rerunCommand(input, 'cf-account')).toStartWith(
			'FABRIKA_IAM_EMAIL_SIGN_IN_FOR=external FABRIKA_IAM_EMAIL_SESSION_DAYS=90 fabrika platform init --provider=cloudflare acme ',
		)
		expect(rerunCommand(parse(REQUIRED), 'cf-account')).toStartWith('fabrika platform init ')
	})

	test('OIDC defaults to the placeholder client, and a real client needs its secret from the environment', () => {
		const oidc = required('--auth-methods=oidc')
		expect(parse([...oidc, '--human-email-domains=example.com']).oidc).toEqual({
			issuer: 'https://accounts.google.com',
			clientId: PLACEHOLDER_OIDC_CLIENT_ID,
			clientSecret: PLACEHOLDER_OIDC_CLIENT_SECRET,
			humanEmailDomains: ['example.com'],
		})
		expect(() => parse([...oidc, '--oidc-client-id=real'])).toThrow('FABRIKA_IAM_OIDC_CLIENT_SECRET is required')
		expect(() => parse([...oidc, '--oidc-client-id=real'], { ...CREDENTIALS, FABRIKA_IAM_OIDC_CLIENT_SECRET: PLACEHOLDER_OIDC_CLIENT_SECRET }))
			.toThrow('still holds the placeholder secret')
		expect(parse([...oidc, '--oidc-client-id=real'], { ...CREDENTIALS, FABRIKA_IAM_OIDC_CLIENT_SECRET: 'real-secret' }).oidc?.clientSecret)
			.toBe('real-secret')
		expect(() => parse([...REQUIRED, '--oidc-client-id=real'])).toThrow('OIDC is not among the IAM authentication methods')
	})

	test('the claims a sign-in must carry come from the environment, and a value IAM would refuse stops init', () => {
		const oidc = required('--auth-methods=oidc')
		const claims = '{"hd":"example.com"}'
		// With password alone too: the Environment may hold a value IAM refuses, and this is how `init` replaces it.
		for (const argv of [oidc, required('--auth-methods=password')]) {
			expect(parse(argv)).not.toHaveProperty('requiredClaims')
			expect(parse(argv, { ...CREDENTIALS, FABRIKA_IAM_OIDC_REQUIRED_CLAIMS: claims }).requiredClaims).toBe(claims)
			expect(() => parse(argv, { ...CREDENTIALS, FABRIKA_IAM_OIDC_REQUIRED_CLAIMS: '{}' })).toThrow('FABRIKA_IAM_OIDC_REQUIRED_CLAIMS')
		}
	})

	test('Resend needs a sender and its key; none refuses a sender', () => {
		const resend = required('--email-provider=resend')
		expect(() => parse(resend)).toThrow('FABRIKA_EMAIL_FROM is missing')
		const withSender = [...resend, '--email-from=Fabrika <auth@example.com>']
		expect(() => parse(withSender)).toThrow('FABRIKA_EMAIL_RESEND_API_KEY is missing')
		const email = parse(withSender, { ...CREDENTIALS, FABRIKA_EMAIL_RESEND_API_KEY: 're_key' }).email
		expect(email.kind === 'provider' ? [Object.fromEntries(email.variables), [...email.secretNames]] : email).toEqual([
			{ FABRIKA_EMAIL_PROVIDER: 'resend', FABRIKA_EMAIL_FROM: 'Fabrika <auth@example.com>', FABRIKA_EMAIL_RESEND_API_KEY: 're_key' },
			['FABRIKA_EMAIL_RESEND_API_KEY'],
		])
		expect(() => parse(required('--email-provider=smtp'))).toThrow(
			'FABRIKA_EMAIL_PROVIDER must be none or one of: ahasend, brevo, cloudflare, cloudflare-binding, lettermint, postmark, resend, ses, smartemailing',
		)
		expect(() => parse([...REQUIRED, '--email-from=x@example.com'])).toThrow('--email-from was given, but the email provider is none')
		expect(() => parse([...REQUIRED, '--email-from-name=Acme'])).toThrow('--email-from-name was given, but the email provider is none')
	})

	test('cloudflare-binding needs only a sender, and no credential', () => {
		const viaBinding = required('--email-provider=cloudflare-binding')
		expect(() => parse(viaBinding)).toThrow('FABRIKA_EMAIL_FROM is missing')
		const email = parse([...viaBinding, '--email-from=Fabrika <auth@example.com>']).email
		expect(email.kind === 'provider' ? [Object.fromEntries(email.variables), [...email.secretNames]] : email).toEqual([
			{ FABRIKA_EMAIL_PROVIDER: 'cloudflare-binding', FABRIKA_EMAIL_FROM: 'Fabrika <auth@example.com>' },
			[],
		])
	})

	test('SmartEmailing reads its variables from the environment, and a refusal never shows a credential', () => {
		const smartEmailing = [...required('--email-provider=smartemailing'), '--email-from=auth@example.com', '--email-from-name=Acme']
		const missing = refusal(() => parse(smartEmailing, { ...CREDENTIALS, FABRIKA_EMAIL_SMARTEMAILING_API_KEY: 'se_private_key' }))
		expect(missing).toContain('FABRIKA_EMAIL_SMARTEMAILING_USERNAME is missing')
		expect(missing).not.toContain('se_private_key')
		const email = parse(smartEmailing, {
			...CREDENTIALS,
			FABRIKA_EMAIL_SMARTEMAILING_USERNAME: 'user@example.com',
			FABRIKA_EMAIL_SMARTEMAILING_API_KEY: 'se_private_key',
		}).email
		expect(rerunCommand(
			parse(smartEmailing, {
				...CREDENTIALS,
				FABRIKA_EMAIL_SMARTEMAILING_USERNAME: 'user@example.com',
				FABRIKA_EMAIL_SMARTEMAILING_API_KEY: 'se_private_key',
			}),
			'cf-account',
		)).toContain('--email-provider=smartemailing --email-from=auth@example.com --email-from-name=Acme')
		expect(email.kind === 'provider' ? [...email.secretNames].sort() : []).toEqual([
			'FABRIKA_EMAIL_SMARTEMAILING_API_KEY',
			'FABRIKA_EMAIL_SMARTEMAILING_USERNAME',
		])
	})

	test('the checkout is --checkout or the default name, refused inside another repository', () => {
		expect(parse([...REQUIRED, '--checkout=elsewhere']).checkout).toBe(join(CWD, 'elsewhere'))
		const repository = mkdtempSync(join(tmpdir(), 'cloudflare-init-repo-'))
		try {
			mkdirSync(join(repository, '.git'))
			expect(() => parseInitArgs(REQUIRED, CREDENTIALS, repository)).toThrow('would sit inside the git repository')
		} finally {
			rmSync(repository, { recursive: true, force: true })
		}
	})

	test('the rerun command repeats every value but the credentials, quoted for a shell', () => {
		const input = parse(
			[
				...REQUIRED.filter((arg) => arg !== '--email-provider=none'),
				'--email-provider=resend',
				'--email-from=Fabrika <auth@example.com>',
				'--admins=ops@example.com',
			],
			{ ...CREDENTIALS, FABRIKA_EMAIL_RESEND_API_KEY: 're_secret_key' },
		)
		const command = rerunCommand(input, 'cf-account')

		expect(command).toBe(
			'fabrika platform init --provider=cloudflare acme --account-id=cf-account --repo=acme/fabrika-platform '
				+ '--console-host=fabrika.example.com --operations-host=errors.example.com --iam-host=iam.example.com '
				+ "--auth-methods=password --email-provider=resend '--email-from=Fabrika <auth@example.com>' --admins=ops@example.com "
				+ `--checkout=${join(CWD, 'fabrika-platform-acme')}`,
		)
		expect(command).not.toContain(API_TOKEN)
		expect(command).not.toContain('re_secret_key')
	})
})

interface Recorded {
	readonly asked: string[]
	readonly effects: string[]
	readonly scaffolds: ScaffoldInput[]
	readonly environments: EnvironmentConfig[]
}

interface RecorderOptions {
	readonly confirms?: Record<string, boolean>
	readonly verified?: boolean
	/** The names of the secrets the Environment holds; a function for a list that cannot be read. */
	readonly held?: readonly string[] | (() => Promise<readonly string[]>)
	readonly scaffoldFailure?: string
	/** The repository is there already. */
	readonly exists?: boolean
	/** The variables the installation's Environment holds; none for a new installation. */
	readonly variables?: Readonly<Record<string, string>>
	/** What the repository's `data-jurisdiction.json` states after the scaffold. */
	readonly stated?: DataJurisdictionSetting
}

const recorder = (options: RecorderOptions) => {
	const recorded: Recorded = { asked: [], effects: [], scaffolds: [], environments: [] }
	const collaborators: InitCollaborators = {
		prompts: {
			confirm: (question, defaultYes) => {
				recorded.asked.push(question)
				return Promise.resolve(options.confirms?.[question] ?? defaultYes ?? false)
			},
		},
		effects: {
			repositoryExists: (repo) => {
				recorded.effects.push(`repositoryExists ${repo}`)
				return Promise.resolve(options.exists ?? false)
			},
			environmentVariables: (repo, environment) => {
				recorded.effects.push(`environmentVariables ${repo} ${environment}`)
				return Promise.resolve(options.variables ?? null)
			},
			environmentSecretNames: (repo, environment) => {
				recorded.effects.push(`environmentSecretNames ${repo} ${environment}`)
				return typeof options.held === 'function' ? options.held() : Promise.resolve(options.held ?? [])
			},
			listAccounts: () => {
				recorded.effects.push('listAccounts')
				return Promise.resolve([{ id: 'cf-account', name: 'Acme' }])
			},
			verifyToken: () => {
				recorded.effects.push('verifyToken')
				return Promise.resolve(options.verified ?? true)
			},
			findZone: (_token, hostname) => {
				recorded.effects.push(`findZone ${hostname}`)
				return Promise.resolve({ id: 'zone', name: 'example.com' })
			},
			scaffold: (input) => {
				recorded.effects.push('scaffold')
				recorded.scaffolds.push(input)
				if (options.scaffoldFailure !== undefined) return Promise.reject(new Error(options.scaffoldFailure))
				return Promise.resolve({ dir: input.dir, created: true, ...(options.stated === undefined ? {} : { dataJurisdiction: options.stated }) })
			},
			configureEnvironment: (config) => {
				recorded.effects.push('configureEnvironment')
				recorded.environments.push(config)
				return Promise.resolve()
			},
			triggerWorkflow: (repo) => {
				recorded.effects.push(`triggerWorkflow ${repo}`)
				return Promise.resolve()
			},
		},
	}
	return { recorded, collaborators }
}

/** Run with an env file in a throwaway XDG home, restoring every variable the run persisted. */
const withEnvFile = async (run: () => Promise<void>): Promise<{ output: string; persisted: Record<string, string> }> => {
	const configHome = await mkdtemp(join(tmpdir(), 'cloudflare-init-xdg-'))
	const saved = { ...process.env }
	const lines: string[] = []
	const stdout = spyOn(console, 'log').mockImplementation((...values) => {
		lines.push(values.map((value) => String(value)).join(' '))
	})
	process.env['XDG_CONFIG_HOME'] = configHome
	try {
		await openEnvFile('acme')
		await run()
		const file = Bun.file(envPath())
		return { output: lines.join('\n'), persisted: (await file.exists()) ? parseEnvFile(await file.text()) : {} }
	} finally {
		stdout.mockRestore()
		for (const name of Object.keys(process.env)) {
			if (!(name in saved)) delete process.env[name]
		}
		Object.assign(process.env, saved)
		await rm(configHome, { recursive: true, force: true })
	}
}

const SCAFFOLD_QUESTION = 'Create acme/fabrika-platform (private) on GitHub and push the platform pipeline?'
const ENVIRONMENT_QUESTION = 'Write them to the acme Environment now (secret VALUES go to GitHub over `gh` stdin)?'
const TRIGGER_QUESTION = 'Run the platform workflow on acme/fabrika-platform now?'
const WRITE_QUESTIONS = [SCAFFOLD_QUESTION, ENVIRONMENT_QUESTION, TRIGGER_QUESTION] as const

describe('the data jurisdiction init proposes', () => {
	const until = '2099-06-30'
	const logs = { resource: 'workers-logs', reason: 'Needed to find faults. Cloudflare may store Workers logs outside the EU' }

	test('is shown before the repository is created: eu, with an exception for the logs and the mail provider', async () => {
		const mail = ['--email-provider=resend', '--email-from=ops@example.com']
		const input = parse([...required(...mail), '--admins=ops@example.com', `--jurisdiction-exceptions-until=${until}`], {
			...CREDENTIALS,
			FABRIKA_EMAIL_RESEND_API_KEY: 'k',
		})
		const { recorded, collaborators } = recorder({ confirms: { [SCAFFOLD_QUESTION]: false } })
		const { output } = await withEnvFile(() => runInit(input, collaborators))
		expect(recorded.scaffolds).toEqual([])
		expect(output).toContain("will keep the installation's data in `eu`")
		expect(output).toContain(`workers-logs, until ${until}, by the operator who ran fabrika platform init: ${logs.reason}`)
		expect(output).toContain(`email:resend, until ${until}, by the operator who ran fabrika platform init: Sends the mail.`)
	})

	test('ends a year from the run by default, and names the choice only when the operator made one', async () => {
		const { recorded, collaborators } = recorder({})
		await withEnvFile(() => runInit(parse([...REQUIRED, '--yes']), collaborators))
		await withEnvFile(() => runInit(parse([...REQUIRED, '--data-jurisdiction=none', '--yes']), collaborators))
		const [proposed, declined] = recorded.scaffolds
		expect(proposed?.dataJurisdiction.chosen).toBeUndefined()
		expect(proposed?.dataJurisdiction.setting.exceptions).toMatchObject([logs])
		const day = proposed?.dataJurisdiction.setting.exceptions[0]?.until ?? ''
		expect(Math.round((Date.parse(day) - Date.now()) / 86_400_000)).toBeWithin(364, 366)
		expect(declined?.dataJurisdiction.chosen).toBe('none')
	})

	test('says that the logs may lie outside the EU and what the end of the exception does', async () => {
		const stated: DataJurisdictionSetting = { jurisdiction: 'eu', exceptions: [{ ...logs, by: 'b', until }] }
		const { output } = await withEnvFile(() => runInit(parse([...REQUIRED, '--yes']), recorder({ stated }).collaborators))
		expect(output).toContain(`Workers logs are on, under an exception until ${until}, and they may lie outside the EU`)
		expect(output).toContain('After its last day a deploy that needs it is refused')
		expect(output).toContain('workers-logs alone only warns')
	})

	test('an exception that ended is the operator to act on, before a run the deploy would refuse', async () => {
		const run = async (resource: string) => {
			const stated: DataJurisdictionSetting = { jurisdiction: 'eu', exceptions: [{ resource, reason: 'r', by: 'b', until: '2020-01-01' }] }
			return (await withEnvFile(() => runInit(parse([...REQUIRED, '--yes']), recorder({ stated }).collaborators))).output
		}
		const files = await run('r2_bucket:prod-notes-files')
		expect(files).toContain('OPERATOR ACTION — the deploy is refused until')
		expect(files).toContain('r2_bucket:prod-notes-files ended on 2020-01-01')
		const ofLogs = await run(logs.resource)
		expect(ofLogs).toContain('workers-logs ended on 2020-01-01. Every deploy warns')
		expect(ofLogs).not.toContain('the deploy is refused until')
	})

	test('a repository prepared before the first init is a new installation, and one whose Environment holds anything is not', async () => {
		const prepared = recorder({ exists: true })
		const { output } = await withEnvFile(() => runInit(parse([...REQUIRED, '--yes']), prepared.collaborators))
		expect(output).toContain('--data-jurisdiction=none declines it.')
		expect(prepared.recorded.scaffolds[0]?.dataJurisdiction.newInstallation).toBe(true)

		const existing = recorder({ exists: true, variables: { FABRIKA_CLOUDFLARE_NAMES: 'fabrika' } })
		const quiet = await withEnvFile(() => runInit(parse([...REQUIRED, '--yes']), existing.collaborators))
		expect(quiet.output).not.toContain("will keep the installation's data")
		expect(quiet.output).toContain('--data-jurisdiction=eu states one')
		expect(existing.recorded.scaffolds[0]?.dataJurisdiction.newInstallation).toBe(false)
	})

	test('an existing installation hears of a missing mail exception when it has the file', async () => {
		const input = parse([...required('--email-provider=resend', '--email-from=ops@example.com'), '--yes'], {
			...CREDENTIALS,
			FABRIKA_EMAIL_RESEND_API_KEY: 'k',
		})
		const held = recorder({ exists: true, stated: { jurisdiction: 'eu', exceptions: [] } })
		const { output } = await withEnvFile(() => runInit(input, held.collaborators))
		expect(output).toContain('Workers logs are off')
		expect(output).toContain('Add one for email:resend')
	})
})

describe('Cloudflare init flow', () => {
	test('a full run confirms each GitHub write and writes the Environment it always wrote', async () => {
		const input = parse([...REQUIRED, '--admins=ops@example.com', '--yes'])
		const { recorded, collaborators } = recorder({})
		const { output, persisted } = await withEnvFile(() => runInit(input, collaborators))

		expect(recorded.asked).toEqual([...WRITE_QUESTIONS])
		expect(recorded.effects).toEqual([
			'environmentSecretNames acme/fabrika-platform acme',
			'listAccounts',
			'verifyToken',
			'findZone fabrika.example.com',
			'findZone errors.example.com',
			'environmentVariables acme/fabrika-platform acme',
			'repositoryExists acme/fabrika-platform',
			'environmentVariables acme/fabrika-platform acme',
			'environmentSecretNames acme/fabrika-platform acme',
			'scaffold',
			'configureEnvironment',
			'triggerWorkflow acme/fabrika-platform',
		])
		expect(recorded.scaffolds).toMatchObject([{ repo: 'acme/fabrika-platform', account: 'acme', dir: join(CWD, 'fabrika-platform-acme') }])
		const environment = recorded.environments[0]
		expect(environment?.environment).toBe('acme')
		expect(environment?.secrets['CLOUDFLARE_ACCOUNT_ID']).toBe('cf-account')
		expect(environment?.secrets['CLOUDFLARE_API_TOKEN']).toBe(API_TOKEN)
		expect(environment?.vars).toEqual({
			FABRIKA_CONTROL_DOMAIN: 'fabrika.example.com',
			OPERATIONS_HOSTNAME: 'errors.example.com',
			FABRIKA_IAM_ISSUER: 'https://iam.example.com',
			FABRIKA_CONTROL_BOOTSTRAP_ADMINS: '["ops@example.com"]',
			FABRIKA_IAM_HOSTNAME: 'iam.example.com',
			FABRIKA_IAM_OIDC_ENABLED: 'false',
			FABRIKA_IAM_PASSWORD_ENABLED: 'true',
			FABRIKA_IAM_EMAIL_SIGN_IN_ENABLED: 'false',
			FABRIKA_IAM_EMAIL_SIGN_IN_FOR: 'external',
			FABRIKA_IAM_EMAIL_SESSION_DAYS: '90',
			FABRIKA_EMAIL_PROVIDER: 'none',
			FABRIKA_IAM_BOOTSTRAP_ADMINS: '["ops@example.com"]',
			FABRIKA_CLOUDFLARE_NAMES: 'fabrika',
		})
		expect(persisted['CLOUDFLARE_ACCOUNT_ID']).toBe('cf-account')
		expect(persisted['FABRIKA_CLOUDFLARE_NAMES']).toBe('fabrika')
		expect(persisted['FABRIKA_IAM_PASSWORD_ENABLED']).toBe('true')
		expect(output).not.toContain(API_TOKEN)
	})

	test('declining an unverified token writes nothing and prints the command that repeats the run', async () => {
		const input = parse(REQUIRED)
		const { recorded, collaborators } = recorder({ verified: false, confirms: { 'Proceed anyway?': false } })
		const { output, persisted } = await withEnvFile(() => runInit(input, collaborators))

		expect(recorded.asked).toEqual(['Proceed anyway?'])
		expect(recorded.effects).toEqual(['environmentSecretNames acme/fabrika-platform acme', 'listAccounts', 'verifyToken'])
		expect(persisted).toEqual({})
		expect(output).toContain(rerunCommand(input, 'cf-account'))
		expect(output).not.toContain(API_TOKEN)
	})

	test('declining the scaffold pushes nothing and stops every later write', async () => {
		const input = parse(REQUIRED)
		const { recorded, collaborators } = recorder({ confirms: { [SCAFFOLD_QUESTION]: false } })
		const { output } = await withEnvFile(() => runInit(input, collaborators))

		expect(recorded.asked).toEqual([SCAFFOLD_QUESTION])
		expect(recorded.effects).not.toContain('scaffold')
		expect(recorded.effects).not.toContain('configureEnvironment')
		expect(recorded.effects).not.toContain('triggerWorkflow acme/fabrika-platform')
		expect(output).toContain(rerunCommand(input, 'cf-account'))
	})

	test('declining the Environment write stops before the trigger', async () => {
		const input = parse(REQUIRED)
		const { recorded, collaborators } = recorder({ confirms: { [ENVIRONMENT_QUESTION]: false } })
		const { output } = await withEnvFile(() => runInit(input, collaborators))

		expect(recorded.asked).toEqual([SCAFFOLD_QUESTION, ENVIRONMENT_QUESTION])
		expect(recorded.effects).toContain('scaffold')
		expect(recorded.effects).not.toContain('configureEnvironment')
		expect(recorded.effects).not.toContain('triggerWorkflow acme/fabrika-platform')
		expect(output).toContain(rerunCommand(input, 'cf-account'))
	})

	test('OIDC, password and Resend together write every variable and secret they need', async () => {
		const input = parse(
			required(
				'--auth-methods=oidc,password,email',
				'--email-provider=resend',
				'--oidc-issuer=https://sso.example.com',
				'--oidc-client-id=client-1',
				'--human-email-domains=example.com,example.org',
				'--email-from=Fabrika <auth@example.com>',
				'--admins=ops@example.com',
			),
			{
				...CREDENTIALS,
				FABRIKA_IAM_OIDC_CLIENT_SECRET: 'oidc-secret',
				FABRIKA_EMAIL_RESEND_API_KEY: 're_key',
				FABRIKA_IAM_EMAIL_SIGN_IN_FOR: 'everyone',
			},
		)
		const { recorded, collaborators } = recorder({})
		const { output, persisted } = await withEnvFile(() => runInit(input, collaborators))
		expect(persisted['FABRIKA_IAM_EMAIL_SIGN_IN_ENABLED']).toBe('true')

		const environment = recorded.environments[0]
		expect(environment?.vars).toEqual({
			FABRIKA_CONTROL_DOMAIN: 'fabrika.example.com',
			OPERATIONS_HOSTNAME: 'errors.example.com',
			FABRIKA_IAM_ISSUER: 'https://iam.example.com',
			FABRIKA_CONTROL_BOOTSTRAP_ADMINS: '["ops@example.com"]',
			FABRIKA_IAM_HOSTNAME: 'iam.example.com',
			FABRIKA_IAM_OIDC_ENABLED: 'true',
			FABRIKA_IAM_PASSWORD_ENABLED: 'true',
			FABRIKA_IAM_EMAIL_SIGN_IN_ENABLED: 'true',
			FABRIKA_IAM_EMAIL_SIGN_IN_FOR: 'everyone',
			FABRIKA_IAM_EMAIL_SESSION_DAYS: '90',
			FABRIKA_EMAIL_PROVIDER: 'resend',
			FABRIKA_IAM_OIDC_ISSUER: 'https://sso.example.com',
			FABRIKA_IAM_OIDC_CLIENT_ID: 'client-1',
			FABRIKA_IAM_HUMAN_EMAIL_DOMAINS: '["example.com","example.org"]',
			FABRIKA_EMAIL_FROM: 'Fabrika <auth@example.com>',
			FABRIKA_IAM_BOOTSTRAP_ADMINS: '["ops@example.com"]',
			FABRIKA_CLOUDFLARE_NAMES: 'fabrika',
		})
		const secrets = environment?.secrets ?? {}
		expect(Object.keys(secrets).sort()).toEqual([
			'CLOUDFLARE_ACCOUNT_ID',
			'CLOUDFLARE_API_TOKEN',
			'FABRIKA_CONTROL_VAULT_KEY',
			'FABRIKA_EMAIL_RESEND_API_KEY',
			'FABRIKA_IAM_DATA_KEY',
			'FABRIKA_IAM_OIDC_CLIENT_SECRET',
			'FABRIKA_IAM_PROVISIONING_KEY',
			'FABRIKA_IAM_SIGNING_KEYS',
			'FABRIKA_RUNNER_KEY',
			'OPERATIONS_SYNC_KEY',
		])
		expect(secrets['CLOUDFLARE_ACCOUNT_ID']).toBe('cf-account')
		expect(secrets['CLOUDFLARE_API_TOKEN']).toBe(API_TOKEN)
		expect(secrets['FABRIKA_IAM_OIDC_CLIENT_SECRET']).toBe('oidc-secret')
		expect(secrets['FABRIKA_EMAIL_RESEND_API_KEY']).toBe('re_key')
		expect(secrets['FABRIKA_IAM_PROVISIONING_KEY']).toStartWith('px_')
		// The account id is stored as a secret but is not a credential: init names the account it deploys into.
		for (const [name, value] of Object.entries(secrets)) {
			if (name !== 'CLOUDFLARE_ACCOUNT_ID') expect(output).not.toContain(value)
		}
	})

	test('SmartEmailing splits its credentials into secrets and the rest into variables, and persists every entry', async () => {
		const input = parse(
			[...required('--email-provider=smartemailing'), '--email-from=auth@example.com', '--email-from-name=Acme'],
			{
				...CREDENTIALS,
				FABRIKA_EMAIL_SMARTEMAILING_USERNAME: 'se_private_user',
				FABRIKA_EMAIL_SMARTEMAILING_API_KEY: 'se_private_key',
				FABRIKA_EMAIL_SMARTEMAILING_TAG: 'fabrika',
			},
		)
		const { recorded, collaborators } = recorder({})
		const { output, persisted } = await withEnvFile(() => runInit(input, collaborators))

		const environment = recorded.environments[0]
		expect(environment?.secrets['FABRIKA_EMAIL_SMARTEMAILING_USERNAME']).toBe('se_private_user')
		expect(environment?.secrets['FABRIKA_EMAIL_SMARTEMAILING_API_KEY']).toBe('se_private_key')
		const mailVariables = Object.entries(environment?.vars ?? {}).filter(([name]) => name.startsWith('FABRIKA_EMAIL_'))
		expect(Object.fromEntries(mailVariables)).toEqual({
			FABRIKA_EMAIL_PROVIDER: 'smartemailing',
			FABRIKA_EMAIL_FROM: 'auth@example.com',
			FABRIKA_EMAIL_FROM_NAME: 'Acme',
			FABRIKA_EMAIL_SMARTEMAILING_TAG: 'fabrika',
		})
		expect(Object.keys(environment?.secrets ?? {})).not.toContain('FABRIKA_EMAIL_RESEND_API_KEY')
		for (
			const name of [
				'FABRIKA_EMAIL_PROVIDER',
				'FABRIKA_EMAIL_FROM',
				'FABRIKA_EMAIL_FROM_NAME',
				'FABRIKA_EMAIL_SMARTEMAILING_USERNAME',
				'FABRIKA_EMAIL_SMARTEMAILING_API_KEY',
				'FABRIKA_EMAIL_SMARTEMAILING_TAG',
			]
		) {
			expect(persisted[name]).toBeDefined()
		}
		expect(output).not.toContain('se_private_')
	})

	test('a later run that does not say everyone takes the e-mail sign-in back to external people, and one without the method leaves nothing wider', async () => {
		const withMail = [
			...required('--auth-methods=password,email', '--email-provider=resend'),
			'--email-from=auth@example.com',
		]
		// What the GitHub Environment holds: a run adds and replaces variables, and removes none.
		const held: Record<string, string> = {}
		const runs: string[] = []
		/** One `init` on the machine of the runs before it, over the env file they left. */
		const run = async (argv: readonly string[], own: Record<string, string>): Promise<Record<string, string | undefined>> => {
			const before = { ...process.env }
			const { recorded, collaborators } = recorder({})
			const confirm = collaborators.prompts.confirm
			let shown = ''
			const lines = spyOn(console, 'log').mockImplementation((...values) => {
				shown += `${values.map(String).join(' ')}\n`
			})
			try {
				Object.assign(process.env, CREDENTIALS, { FABRIKA_EMAIL_RESEND_API_KEY: 're_key' }, own)
				await openEnvFile('acme')
				await runInit(parseInitArgs(argv, process.env, CWD), {
					...collaborators,
					prompts: {
						confirm: (question, defaultYes) => {
							if (question === SCAFFOLD_QUESTION) runs.push(shown)
							return confirm(question, defaultYes)
						},
					},
				})
			} finally {
				lines.mockRestore()
				for (const name of Object.keys(process.env)) {
					if (!(name in before)) delete process.env[name]
				}
				Object.assign(process.env, before)
			}
			Object.assign(held, recorded.environments[0]?.vars)
			return {
				enabled: held['FABRIKA_IAM_EMAIL_SIGN_IN_ENABLED'],
				audience: held['FABRIKA_IAM_EMAIL_SIGN_IN_FOR'],
				days: held['FABRIKA_IAM_EMAIL_SESSION_DAYS'],
			}
		}

		await withEnvFile(async () => {
			const everyone = { FABRIKA_IAM_EMAIL_SIGN_IN_FOR: 'everyone', FABRIKA_IAM_EMAIL_SESSION_DAYS: '30' }
			expect(await run(withMail, everyone)).toEqual({ enabled: 'true', audience: 'everyone', days: '30' })
			expect(await run(withMail, {})).toEqual({ enabled: 'true', audience: 'external', days: '90' })
			await run(withMail, everyone)
			expect(await run(required('--auth-methods=password'), {})).toEqual({ enabled: 'false', audience: 'external', days: '90' })
			expect(await run(withMail, {})).toEqual({ enabled: 'true', audience: 'external', days: '90' })
		})

		// Each run said whom the method serves before it asked for its first write.
		expect(runs.map((shown) => /Signing in by e-mail: (off|on for (?:everyone|external people only))/.exec(shown)?.[1])).toEqual([
			'on for everyone',
			'on for external people only',
			'on for everyone',
			'off',
			'on for external people only',
		])
	})

	test('declining the trigger leaves the run to the operator', async () => {
		const input = parse(REQUIRED)
		const { recorded, collaborators } = recorder({ confirms: { [TRIGGER_QUESTION]: false } })
		const { output } = await withEnvFile(() => runInit(input, collaborators))

		expect(recorded.effects).not.toContain('triggerWorkflow acme/fabrika-platform')
		expect(output).toContain('gh workflow run platform.yml --repo acme/fabrika-platform')
	})

	test('a resumed run reuses the generated keys it persisted', async () => {
		const input = parse(REQUIRED)
		const first = recorder({})
		const second = recorder({})
		await withEnvFile(async () => {
			await runInit(input, first.collaborators)
			await runInit(input, second.collaborators)
		})

		expect(second.recorded.environments[0]?.secrets).toEqual(first.recorded.environments[0]?.secrets ?? {})
	})
})

/** Every secret `init` writes to the Environment of a password installation without a mail provider. */
const GIVEN_SECRETS = ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN']
const GENERATED_SECRETS = [
	'FABRIKA_CONTROL_VAULT_KEY',
	'FABRIKA_IAM_DATA_KEY',
	'FABRIKA_IAM_PROVISIONING_KEY',
	'FABRIKA_IAM_SIGNING_KEYS',
	'FABRIKA_RUNNER_KEY',
	'OPERATIONS_SYNC_KEY',
]

describe('Cloudflare init over an Environment that holds the keys', () => {
	const input = parse([...REQUIRED, '--yes'])

	/** Run `init` with no key in its environment, and report the refusal and what the run left in the env file. */
	const refused = async (options: RecorderOptions) => {
		const { recorded, collaborators } = recorder(options)
		let message = ''
		const { persisted } = await withEnvFile(async () => {
			message = await runInit(input, collaborators).then(() => 'not refused', (error: unknown) => String(error))
		})
		return { recorded, message, persisted }
	}

	test('the generated keys are exactly the secrets the run was not given', async () => {
		const { recorded, collaborators } = recorder({ held: [] })
		await withEnvFile(() => runInit(input, collaborators))
		expect(Object.keys(recorded.environments[0]?.secrets ?? {}).sort()).toEqual([...GIVEN_SECRETS, ...GENERATED_SECRETS].sort())
	})

	for (const name of GENERATED_SECRETS) {
		test(`a run that does not name ${name} stops before it writes anything`, async () => {
			const { recorded, message, persisted } = await refused({ held: [name] })

			expect(message).toContain(`The acme Environment on acme/fabrika-platform already holds ${name},`)
			expect(message).toContain('fabrika/cloudflare/acme/.env')
			expect(recorded.asked).toEqual([])
			expect(recorded.effects).toEqual(['environmentSecretNames acme/fabrika-platform acme'])
			expect(persisted).toEqual({})
		})
	}

	test('a list that cannot be read stops the run: it does not count as an empty one', async () => {
		const { recorded, message, persisted } = await refused({ held: () => Promise.reject(new Error('HTTP 403')) })

		expect(message).toContain('HTTP 403')
		expect(recorded.asked).toEqual([])
		expect(recorded.effects).toEqual(['environmentSecretNames acme/fabrika-platform acme'])
		expect(persisted).toEqual({})
	})

	test('a run with the env file writes the keys it holds, and generates only one the Environment does not hold', async () => {
		const first = recorder({})
		const second = recorder({ held: GENERATED_SECRETS.filter((name) => name !== 'FABRIKA_IAM_DATA_KEY') })
		await withEnvFile(async () => {
			await runInit(input, first.collaborators)
			delete process.env['FABRIKA_IAM_DATA_KEY']
			await runInit(input, second.collaborators)
		})

		const { FABRIKA_IAM_DATA_KEY: firstDataKey, ...kept } = first.recorded.environments[0]?.secrets ?? {}
		const { FABRIKA_IAM_DATA_KEY: secondDataKey, ...rewritten } = second.recorded.environments[0]?.secrets ?? {}
		expect(rewritten).toEqual(kept)
		expect(Buffer.from(secondDataKey ?? '', 'base64')).toHaveLength(32)
		expect(secondDataKey).not.toBe(firstDataKey)
	})

	test('a run whose own environment names the keys writes those', async () => {
		const named = Object.fromEntries(GENERATED_SECRETS.map((name) => [name, `${name}-in-use-by-the-installation`]))
		const { recorded, collaborators } = recorder({ held: GENERATED_SECRETS })
		const { persisted } = await withEnvFile(async () => {
			Object.assign(process.env, named)
			await runInit(input, collaborators)
		})

		// Saved as well, so the next run on this machine names them too.
		expect(persisted).toMatchObject(named)
		expect(recorded.environments[0]?.secrets).toMatchObject(named)
		expect(recorded.effects).toContain('triggerWorkflow acme/fabrika-platform')
	})

	test('a run that never reached the repository saves the OIDC client and its secret together, for the next one', async () => {
		const oidc = parse([...required('--auth-methods=oidc'), '--oidc-client-id=client-2', '--yes'], {
			...CREDENTIALS,
			FABRIKA_IAM_OIDC_CLIENT_SECRET: 'secret-2',
		})
		const { collaborators } = recorder({ scaffoldFailure: 'the push failed' })
		const { persisted } = await withEnvFile(async () => {
			await expect(runInit(oidc, collaborators)).rejects.toThrow('the push failed')
		})

		expect(persisted).toMatchObject({ FABRIKA_IAM_OIDC_CLIENT_ID: 'client-2', FABRIKA_IAM_OIDC_CLIENT_SECRET: 'secret-2' })
	})

	test('a run that never reached the repository saves the keys it was given, for the next one', async () => {
		const named = Object.fromEntries(GENERATED_SECRETS.map((name) => [name, `${name}-in-use-by-the-installation`]))
		const { collaborators } = recorder({ scaffoldFailure: 'the push failed' })
		const { persisted } = await withEnvFile(async () => {
			Object.assign(process.env, named)
			await expect(runInit(input, collaborators)).rejects.toThrow('the push failed')
		})

		expect(persisted).toMatchObject(named)
	})

	test('a run that never reached the repository saves no generated key, so the next one is still refused', async () => {
		// A `gh` login that cannot see a private repository reads its Environment as missing, and then fails to create it.
		const { message, persisted } = await refused({ scaffoldFailure: 'the repository name already exists' })

		expect(message).toContain('the repository name already exists')
		expect(Object.keys(persisted).filter((name) => GENERATED_SECRETS.includes(name))).toEqual([])
	})
})
