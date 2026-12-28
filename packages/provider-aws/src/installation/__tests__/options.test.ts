// What `install` and `upgrade` read: every value from its flag or the variable beside it, the defaults, a credential
// from the environment alone, and each value of another form refused by its flag, never quoting it.

import { describe, expect, test } from 'bun:test'
import { AWS_PLATFORM_REPOSITORY, awsChoicesFrom, awsInstallChoices, parseAwsInstallArgs, parseAwsUpgradeArgs } from '../options'
import { awsChoiceChanges, encodeAwsInstallationRecord, parseAwsInstallationRecord } from '../record'

const certificate = (n: number) => `arn:aws:acm:eu-central-1:123456789012:certificate/00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
/** The certificates `ARGV` names, as the run settles them. */
const SETTLED = { iam: certificate(1), control: certificate(2), operations: certificate(3), apps: certificate(4) }
const COMMIT = 'a'.repeat(40)
const BASE_IMAGE = `docker.io/oven/bun@sha256:${'b'.repeat(64)}`
const ARGV = [
	'--account-id=123456789012',
	'--region=eu-central-1',
	'--environment=production',
	'--iam-host=IAM.example.com',
	'--control-host=control.example.com',
	'--operations-host=operations.example.com',
	`--iam-certificate=${certificate(1)}`,
	`--control-certificate=${certificate(2)}`,
	`--operations-certificate=${certificate(3)}`,
	'--apps-host=apps.example.com',
	`--apps-certificate=${certificate(4)}`,
	`--commit=${COMMIT}`,
	`--base-image=${BASE_IMAGE}`,
	'--cloudtrail=off',
]

describe("the AWS installation's options", () => {
	test('an install: the plan, the release, password sign-in and no mail unless named', () => {
		const options = parseAwsInstallArgs(ARGV, {})
		const choices = awsInstallChoices(options, SETTLED)
		expect(choices.plan).toEqual({
			accountId: '123456789012',
			region: 'eu-central-1',
			vpcCidrs: { apps: '10.80.0.0/16', platform: '10.81.0.0/16' },
			// Hosts lower-case, as the balancers and the manifest compare them.
			hosts: { iam: 'iam.example.com', control: 'control.example.com', operations: 'operations.example.com' },
			certificates: { iam: certificate(1), control: certificate(2), operations: certificate(3) },
			appsDefault: { host: 'apps.example.com', certificate: certificate(4) },
			// Unless named: 30 days of log groups, a single-zone database with 7 days of backups in its own region, one task
			// per service and unversioned buckets, as before the choices existed.
			logRetentionDays: 30,
			database: { multiAz: false, backupDays: 7, backupCopyRegion: null },
			platformTasks: 1,
			bucketVersioning: 'off',
			// Unless named: no AWS Backup.
			backup: null,
			auditBucketDays: null,
			// As named: an install has no default for it (ADR-0095).
			cloudTrail: false,
			// Unless named: one balancer for the platform and the applications (ADR-0095).
			platformBalancer: 'shared',
		})
		// Unless named: IAM's own defaults, 30 days of sign-ins and every audit event.
		expect(choices.iamRetention).toEqual({ authLogDays: 30, auditDays: null })
		expect(options.release).toEqual({ repository: AWS_PLATFORM_REPOSITORY, commitSha: COMMIT })
		expect(options.baseImage).toBe(BASE_IMAGE)
		expect(choices.mcpAuthoring).toBe(false)
		expect(choices.environment).toBe('production')
		expect(options.unattended).toBe(false)
		expect(options.bringUp).toEqual({ authentication: { passwordEnabled: true }, email: { kind: 'none' } })
	})

	test("an install may leave a certificate to the run, never a host; a named certificate wins over the run's", () => {
		const bare = parseAwsInstallArgs(ARGV.filter((arg) => !arg.includes('-certificate=')), {})
		expect(bare.certificates).toEqual({})
		expect(bare.hosts).toEqual({
			iam: 'iam.example.com',
			control: 'control.example.com',
			operations: 'operations.example.com',
			apps: 'apps.example.com',
		})
		const found = { iam: certificate(5), control: certificate(6), operations: certificate(7), apps: certificate(8) }
		expect(awsInstallChoices(bare, found).plan.certificates).toEqual({ iam: certificate(5), control: certificate(6), operations: certificate(7) })
		const named = parseAwsInstallArgs(ARGV, {})
		expect(named.certificates).toEqual(SETTLED)
		expect(awsInstallChoices(named, found).plan.appsDefault.certificate).toBe(certificate(4))
		expect(() => parseAwsInstallArgs(ARGV.filter((arg) => !arg.startsWith('--apps-host')), {})).toThrow(
			'--apps-host=<value> or FABRIKA_AWS_APPS_HOST is required',
		)
		expect(() => parseAwsInstallArgs(ARGV.filter((arg) => !arg.startsWith('--environment')), {})).toThrow('--environment=<value>')
	})

	test('each value may come from its variable instead, and the OIDC secret from the environment alone', () => {
		const options = parseAwsInstallArgs(
			[...ARGV.filter((arg) => !arg.startsWith('--region') && !arg.startsWith('--commit')), '--auth-methods=oidc', '--oidc-client-id=fabrika', '--yes'],
			{
				FABRIKA_AWS_REGION: 'eu-central-1',
				FABRIKA_PLATFORM_COMMIT: COMMIT,
				FABRIKA_IAM_OIDC_ISSUER: 'https://login.example.com',
				FABRIKA_IAM_OIDC_CLIENT_SECRET: 'never-quoted',
				FABRIKA_IAM_OIDC_REQUIRED_CLAIMS: '{"hd":"example.com"}',
				FABRIKA_AWS_PLATFORM_VPC_CIDR: '10.90.0.0/16',
			},
		)
		expect(options.region).toBe('eu-central-1')
		expect(awsInstallChoices(options, SETTLED).plan.vpcCidrs.platform).toBe('10.90.0.0/16')
		expect(options.unattended).toBe(true)
		expect(options.bringUp.authentication).toEqual({
			passwordEnabled: false,
			oidc: { issuer: 'https://login.example.com', clientId: 'fabrika', clientSecret: 'never-quoted', requiredClaims: '{"hd":"example.com"}' },
		})
		expect(() => parseAwsInstallArgs([...ARGV, '--auth-methods=oidc', '--oidc-issuer=https://login.example.com', '--oidc-client-id=x'], {})).toThrow(
			'FABRIKA_IAM_OIDC_CLIENT_SECRET is required in the environment (it has no flag)',
		)
	})

	test('signing in by e-mail is chosen beside another method, and needs mail', () => {
		expect(() => parseAwsInstallArgs([...ARGV, '--auth-methods=password,email'], {})).toThrow('needs an email provider')
		const { bringUp } = parseAwsInstallArgs([...ARGV, '--auth-methods=password,email', '--email-provider=resend', '--email-from=auth@example.com'], {
			FABRIKA_EMAIL_RESEND_API_KEY: 're_key',
			FABRIKA_IAM_EMAIL_SIGN_IN_FOR: 'everyone',
		})
		expect(bringUp.authentication).toEqual({ passwordEnabled: true, emailSignIn: { audience: 'everyone' } })
	})

	test('a value of another form is refused by its flag, never quoting it', () => {
		const refused = (argv: readonly string[]) => {
			try {
				parseAwsInstallArgs(argv, {})
			} catch (error) {
				return String(error)
			}
			return 'accepted'
		}
		const swap = (flag: string, value: string) => [...ARGV.filter((arg) => !arg.startsWith(`${flag}=`)), `${flag}=${value}`]
		expect(refused(swap('--commit', 'main-secret-branch'))).toContain('--commit is not')
		expect(refused(swap('--commit', 'main-secret-branch'))).not.toContain('main-secret-branch')
		expect(refused(swap('--base-image', 'oven/bun:latest'))).toContain('--base-image is not an image by digest')
		expect(refused(swap('--environment', 'Prod Env'))).toContain('--environment is not')
		expect(refused(swap('--repository', 'not a repo'))).toContain('--repository is not owner/name')
		expect(refused(swap('--mcp-authoring', 'maybe'))).toContain('--mcp-authoring must be on or off')
		// A retention IAM or CloudWatch Logs would refuse, or a typo it would read as another value, is refused here.
		for (const value of ['0', '30d', '100000', '-1', '1e3']) {
			expect(refused(swap('--iam-auth-log-retention-days', value))).toContain('--iam-auth-log-retention-days is not a whole number of days')
			expect(refused(swap('--iam-audit-retention-days', value))).toContain('--iam-audit-retention-days is not a whole number of days')
		}
		for (const value of ['31', '0', '30d', 'forever', '3653.0']) {
			expect(refused(swap('--log-retention-days', value))).toContain('--log-retention-days is not a retention CloudWatch Logs takes')
		}
		expect(refused([...ARGV, '--token=hidden'])).toContain('`--token` is not an argument of this command')
		expect(refused([...ARGV, '--token=hidden'])).not.toContain('hidden')
		expect(refused(ARGV.filter((arg) => !arg.startsWith('--account-id')))).toContain('--account-id')
		// The account and the region are checked before any call is made with them.
		expect(refused(swap('--account-id', '12345'))).toContain('--account-id is not an account id')
		expect(refused(swap('--region', 'eu-central-1.evil'))).toContain('--region is not a region name')
	})

	test('the retentions come from their flags or the variables IAM and Control read, the audit one also as forever', () => {
		const named = awsInstallChoices(
			parseAwsInstallArgs([...ARGV, '--iam-auth-log-retention-days=90', '--iam-audit-retention-days=400', '--log-retention-days=400'], {}),
			SETTLED,
		)
		expect([named.iamRetention, named.plan.logRetentionDays]).toEqual([{ authLogDays: 90, auditDays: 400 }, 400])
		const fromEnvironment = awsInstallChoices(
			parseAwsInstallArgs(ARGV, {
				FABRIKA_IAM_AUTH_LOG_RETENTION_DAYS: '365',
				FABRIKA_IAM_AUDIT_RETENTION_DAYS: 'forever',
				FABRIKA_AWS_LOG_RETENTION_DAYS: '3653',
			}),
			SETTLED,
		)
		expect([fromEnvironment.iamRetention, fromEnvironment.plan.logRetentionDays]).toEqual([{ authLogDays: 365, auditDays: null }, 3653])
	})

	test("the database's settings, the task count and the versioning come from their flags or variables, each checked", () => {
		const named = awsInstallChoices(
			parseAwsInstallArgs(
				[...ARGV, '--database-multi-az=on', '--database-backup-days=35', '--database-backup-copy-region=eu-west-1', '--platform-tasks=4'],
				{ FABRIKA_AWS_BUCKET_VERSIONING: 'on' },
			),
			SETTLED,
		)
		expect(named.plan).toMatchObject({
			database: { multiAz: true, backupDays: 35, backupCopyRegion: 'eu-west-1' },
			platformTasks: 4,
			bucketVersioning: 'on',
			auditBucketDays: null,
		})
		const refused = (argv: readonly string[]): string => {
			try {
				parseAwsInstallArgs(argv, {})
			} catch (error) {
				return error instanceof Error ? error.message : String(error)
			}
			return 'accepted'
		}
		for (const value of ['0', '36', '7.5', '07d']) {
			expect(refused([...ARGV, `--database-backup-days=${value}`])).toContain('--database-backup-days is not a whole number of days from 1 to 35')
		}
		for (const value of ['0', '5', 'two']) {
			expect(refused([...ARGV, `--platform-tasks=${value}`])).toContain('--platform-tasks is not a whole number from 1 to 4')
		}
		for (const flag of ['--database-multi-az', '--bucket-versioning']) expect(refused([...ARGV, `${flag}=yes`])).toContain(`${flag} is not on or off`)
		expect(refused([...ARGV, '--database-backup-copy-region=Europe'])).toContain('--database-backup-copy-region is not a region name')
		// A copy in the installation's own region is no copy elsewhere.
		const own = parseAwsInstallArgs([...ARGV, '--database-backup-copy-region=eu-central-1'], {})
		expect(() => awsInstallChoices(own, SETTLED)).toThrow("--database-backup-copy-region is the installation's own region")
	})

	test('AWS Backup: governance mode and 35 days unless named, a copy region required, compliance only when named', () => {
		const refused = (argv: readonly string[], env: Readonly<Record<string, string>> = {}): string => {
			try {
				awsInstallChoices(parseAwsInstallArgs(argv, env), SETTLED)
			} catch (error) {
				return error instanceof Error ? error.message : String(error)
			}
			return 'accepted'
		}
		const on = awsInstallChoices(parseAwsInstallArgs([...ARGV, '--aws-backup=on', '--aws-backup-copy-region=eu-west-1'], {}), SETTLED)
		expect(on.plan.backup).toEqual({ lock: 'governance', days: 35, copyRegion: 'eu-west-1' })
		const compliance = awsInstallChoices(
			parseAwsInstallArgs(ARGV, {
				FABRIKA_AWS_BACKUP: 'on',
				FABRIKA_AWS_BACKUP_LOCK: 'compliance',
				FABRIKA_AWS_BACKUP_DAYS: '90',
				FABRIKA_AWS_BACKUP_COPY_REGION: 'eu-west-1',
			}),
			SETTLED,
		)
		expect(compliance.plan.backup).toEqual({ lock: 'compliance', days: 90, copyRegion: 'eu-west-1' })
		expect(refused([...ARGV, '--aws-backup=on'])).toBe(
			'--aws-backup-copy-region=<region> or FABRIKA_AWS_BACKUP_COPY_REGION is required with AWS Backup',
		)
		expect(refused([...ARGV, '--aws-backup=on', '--aws-backup-copy-region=eu-central-1'])).toContain("the installation's own region")
		expect(refused([...ARGV, '--aws-backup=on', '--aws-backup-copy-region=Europe'])).toContain('--aws-backup-copy-region is not a region name')
		expect(refused([...ARGV, '--aws-backup=yes'])).toContain('--aws-backup is not on or off')
		expect(refused([...ARGV, '--aws-backup=on', '--aws-backup-lock=legal-hold'])).toContain('--aws-backup-lock is not governance or compliance')
		for (const value of ['0', '6', '3651', '30.5']) {
			expect(refused([...ARGV, `--aws-backup-days=${value}`])).toContain('--aws-backup-days is not a whole number of days from 7 to 3650')
		}
		// A lock or a region named without AWS Backup on is a mistake, not a choice.
		expect(refused([...ARGV, '--aws-backup-lock=compliance'])).toBe('aws: --aws-backup-lock named while AWS Backup is off; add --aws-backup=on')
	})

	test('an upgrade never undoes AWS Backup: not off, not another copy region, a compliance lock and its days kept', () => {
		const where = { accountId: '123456789012', region: 'eu-central-1' }
		const governance = awsInstallChoices(
			parseAwsInstallArgs([...ARGV, '--aws-backup=on', '--aws-backup-copy-region=eu-west-1'], {}),
			SETTLED,
		)
		// What the account's backup stack holds is what the run applied last: here, what the record says.
		const upgrade = (named: Readonly<Record<string, string>>, base = governance) => awsChoicesFrom(where, named, base, base.plan.backup)
		// Kept unless named; governance may change its days or become compliance.
		expect(upgrade({}).plan.backup).toEqual(governance.plan.backup)
		expect(upgrade({ awsBackupDays: '14' }).plan.backup).toEqual({ lock: 'governance', days: 14, copyRegion: 'eu-west-1' })
		const compliance = upgrade({ awsBackupLock: 'compliance' })
		expect(compliance.plan.backup).toEqual({ lock: 'compliance', days: 35, copyRegion: 'eu-west-1' })
		expect(() => upgrade({ awsBackup: 'off' })).toThrow('an upgrade does not turn AWS Backup off')
		expect(() => upgrade({ awsBackupCopyRegion: 'eu-north-1' })).toThrow("an upgrade does not move AWS Backup's copy from eu-west-1")
		expect(() => upgrade({ awsBackupLock: 'governance' }, compliance)).toThrow('locked in compliance mode for 35 days')
		expect(() => upgrade({ awsBackupDays: '60' }, compliance)).toThrow('locked in compliance mode for 35 days')
		expect(upgrade({ awsBackupLock: 'compliance', awsBackupDays: '35' }, compliance).plan.backup).toEqual(compliance.plan.backup)
		// A record ahead of the account (a run that stopped before the backup stack) locked nothing: each may change.
		expect(awsChoicesFrom(where, { awsBackup: 'off' }, compliance, null).plan.backup).toBeNull()
		expect(awsChoicesFrom(where, { awsBackupLock: 'governance', awsBackupCopyRegion: 'eu-north-1' }, compliance, null).plan.backup).toEqual({
			lock: 'governance',
			days: 35,
			copyRegion: 'eu-north-1',
		})
	})

	test('the audit bucket is off unless named, takes 1 to 36500 days, and is never off again once held', () => {
		const days = (argv: readonly string[], env: Record<string, string> = {}) => awsInstallChoices(parseAwsInstallArgs([...ARGV, ...argv], env), SETTLED)
		expect(days([]).plan.auditBucketDays).toBeNull()
		expect(days(['--audit-bucket-retention-days=off']).plan.auditBucketDays).toBeNull()
		const held = days(['--audit-bucket-retention-days=2555'])
		expect(held.plan.auditBucketDays).toBe(2555)
		expect(days([], { FABRIKA_AWS_AUDIT_BUCKET_RETENTION_DAYS: '36500' }).plan.auditBucketDays).toBe(36_500)
		for (const value of ['0', '36501', '7.5', 'forever']) {
			expect(() => days([`--audit-bucket-retention-days=${value}`])).toThrow(
				'--audit-bucket-retention-days is not a whole number of days from 1 to 36500, or off',
			)
		}
		// An upgrade keeps the held days unless it names others; `off` over a bucket is refused, since Object Lock stays.
		const upgrade = (argv: readonly string[]) => {
			const options = parseAwsUpgradeArgs([
				'--account-id=123456789012',
				'--region=eu-central-1',
				`--commit=${COMMIT}`,
				`--base-image=${BASE_IMAGE}`,
				...argv,
			], {})
			return awsChoicesFrom(options, options.named, held)
		}
		expect(upgrade([]).plan.auditBucketDays).toBe(2555)
		expect(upgrade(['--audit-bucket-retention-days=3650']).plan.auditBucketDays).toBe(3650)
		expect(() => upgrade(['--audit-bucket-retention-days=off'])).toThrow('the installation has an audit bucket, which stays')
		// The record keeps the days; one an earlier release wrote, without them, reads as no bucket.
		expect(parseAwsInstallationRecord(encodeAwsInstallationRecord(held)).plan.auditBucketDays).toBe(2555)
		const { auditBucketDays: _dropped, ...earlier } = days([]).plan
		const text = JSON.stringify({ ...JSON.parse(encodeAwsInstallationRecord(held)), plan: earlier })
		expect(parseAwsInstallationRecord(text).plan.auditBucketDays).toBeNull()
	})

	test("an install names the installation's own trail, with no default; an upgrade keeps it, an earlier release's record holds one", () => {
		const bare = ARGV.filter((arg) => !arg.startsWith('--cloudtrail='))
		const install = (argv: readonly string[], env: Record<string, string> = {}) =>
			awsInstallChoices(parseAwsInstallArgs([...bare, ...argv], env), SETTLED)
		// Off saves money only where another trail exists; in a dedicated account it gives up everything past 90 days.
		expect(() => install([])).toThrow('--cloudtrail=<on|off> or FABRIKA_AWS_CLOUDTRAIL is required')
		expect(install(['--cloudtrail=off']).plan.cloudTrail).toBe(false)
		const on = install(['--cloudtrail=on'])
		expect(on.plan.cloudTrail).toBe(true)
		expect(install([], { FABRIKA_AWS_CLOUDTRAIL: 'on' }).plan.cloudTrail).toBe(true)
		expect(() => install(['--cloudtrail=yes'])).toThrow('--cloudtrail is not on or off')
		const upgrade = (argv: readonly string[], base: typeof on) => {
			const options = parseAwsUpgradeArgs([
				'--account-id=123456789012',
				'--region=eu-central-1',
				`--commit=${COMMIT}`,
				`--base-image=${BASE_IMAGE}`,
				...argv,
			], {})
			return awsChoicesFrom(options, options.named, base)
		}
		expect(upgrade([], on).plan.cloudTrail).toBe(true)
		expect(upgrade(['--cloudtrail=off'], on).plan.cloudTrail).toBe(false)
		expect(upgrade([], install(['--cloudtrail=off'])).plan.cloudTrail).toBe(false)
		expect(awsChoiceChanges(on, upgrade(['--cloudtrail=off'], on)).named).toEqual(["the installation's own CloudTrail trail from on to off"])
		// Every earlier release made the trail: its record, without the choice, reads as on, so an upgrade keeps it.
		const off = install(['--cloudtrail=off'])
		expect(parseAwsInstallationRecord(encodeAwsInstallationRecord(off)).plan.cloudTrail).toBe(false)
		const { cloudTrail: _dropped, ...earlier } = off.plan
		const text = JSON.stringify({ ...JSON.parse(encodeAwsInstallationRecord(on)), plan: earlier })
		expect(parseAwsInstallationRecord(text).plan.cloudTrail).toBe(true)
	})

	test('an upgrade names only what it changes; sign-in and mail are no arguments of it', () => {
		const upgrade = parseAwsUpgradeArgs(['--account-id=123456789012', '--region=eu-central-1', `--commit=${COMMIT}`, `--base-image=${BASE_IMAGE}`], {})
		expect(upgrade.named).toEqual({})
		expect('bringUp' in upgrade).toBe(false)
		const renewed = parseAwsUpgradeArgs(
			[
				'--account-id=123456789012',
				'--region=eu-central-1',
				`--commit=${COMMIT}`,
				`--base-image=${BASE_IMAGE}`,
				`--control-certificate=${certificate(9)}`,
				'--iam-host=IAM.example.com',
			],
			{},
		)
		expect(renewed.named).toEqual({ controlCertificate: certificate(9), iamHost: 'iam.example.com' })
		expect(() => parseAwsUpgradeArgs([...ARGV, '--auth-methods=password'], {})).toThrow('`--auth-methods` is not an argument of this command')
		expect(() => parseAwsUpgradeArgs([...ARGV, '--email-provider=smtp'], {})).toThrow('`--email-provider` is not an argument of this command')
	})

	test("an install's choices are each required, a network's range alone taking its default", () => {
		expect(() => parseAwsInstallArgs(ARGV.filter((arg) => !arg.startsWith('--iam-host')), {})).toThrow(
			'--iam-host=<value> or FABRIKA_PLATFORM_IAM_HOST is required',
		)
		expect(() => parseAwsInstallArgs(ARGV.filter((arg) => !arg.startsWith('--environment')), {})).toThrow('--environment=<value>')
	})

	test("the platform's balancer: shared unless named, kept by an upgrade, and from own only through both (ADR-0095)", () => {
		const options = parseAwsInstallArgs(ARGV, {})
		const held = awsInstallChoices(parseAwsInstallArgs([...ARGV, '--platform-balancer=own'], {}), SETTLED)
		expect(held.plan.platformBalancer).toBe('own')
		const upgrade = (value?: string) => awsChoicesFrom(options, value === undefined ? {} : { platformBalancer: value }, held).plan.platformBalancer
		expect(upgrade()).toBe('own')
		expect(upgrade('both')).toBe('both')
		expect(() => upgrade('shared')).toThrow('upgrade with both, move them to the shared balancer, then name shared')
		const both = { ...held, plan: { ...held.plan, platformBalancer: 'both' as const } }
		expect(awsChoicesFrom(options, { platformBalancer: 'shared' }, both).plan.platformBalancer).toBe('shared')
		expect(awsChoicesFrom(options, { platformBalancer: 'own' }, both).plan.platformBalancer).toBe('own')
		// Back from shared, likewise through both: own would delete the rules the hosts point at.
		const onShared = { ...held, plan: { ...held.plan, platformBalancer: 'shared' as const } }
		expect(() => awsChoicesFrom(options, { platformBalancer: 'own' }, onShared)).toThrow('upgrade with both, move them to the platform')
		expect(awsChoicesFrom(options, { platformBalancer: 'both' }, onShared).plan.platformBalancer).toBe('both')
		expect(() => parseAwsInstallArgs([...ARGV, '--platform-balancer=one'], {})).toThrow('own, both or shared')
		// A record an earlier release wrote names none: that installation has two balancers.
		const shared = awsInstallChoices(options, SETTLED)
		const earlier = encodeAwsInstallationRecord(shared).replace(',"platformBalancer":"shared"', '')
		expect(earlier).not.toContain('platformBalancer')
		expect(parseAwsInstallationRecord(earlier).plan.platformBalancer).toBe('own')
	})
})
