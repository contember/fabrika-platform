// The Secrets Manager client against the fake endpoint: the environment's secret found or created holding `{}` and
// checked to be exactly the one named; a run's version written whole under its own id and label, never `AWSCURRENT`;
// the labelled versions listed without a value; a label moved by naming the version that holds it; a reference to one
// key of one version; and no value in any error, an input of another form refused before anything is sent.

import { describe, expect, test } from 'bun:test'
import { AwsError, SECRETS_MANAGER } from '../aws/json'
import { MAX_SECRET_BYTES, SECRET_REFERENCE, secretReference, secretsManagerClient } from '../aws/secrets-manager'
import { awsError, fakeAws } from './helpers/fake-aws'

const NAME = 'fabrika/apps/notes/prod'
const ARN = `arn:aws:secretsmanager:eu-central-1:123456789012:secret:${NAME}-AbC123`
const LOCATION = { region: 'eu-central-1', accountId: '123456789012' }
const RUN = '01900000-0000-7000-8000-000000000009'
const LABEL = `fabrika-run-${RUN}`
const VALUES = { API_TOKEN: 'token-value', FABRIKA_IAM_RPC_KEY: 'rpc-key' }

describe('secretsManagerClient', () => {
	test("finds the environment's secret, or creates it holding {} and untagged, and takes only exactly its own", async () => {
		const found = fakeAws(SECRETS_MANAGER, { DescribeSecret: () => ({ ARN, Name: NAME }) })
		const client = secretsManagerClient(found.options)
		expect(await client.ensureSecret({ name: NAME, location: LOCATION, description: 'the secrets' })).toBe(ARN)
		expect(found.calls.map((call) => call.operation)).toEqual(['DescribeSecret'])
		expect(await client.findSecret({ name: NAME, location: LOCATION })).toBe(ARN)

		const created = fakeAws(SECRETS_MANAGER, {
			DescribeSecret: () => awsError('ResourceNotFoundException'),
			CreateSecret: () => ({ ARN, Name: NAME, VersionId: 'initial-x' }),
		})
		expect(await secretsManagerClient(created.options).ensureSecret({ name: NAME, location: LOCATION, description: 'the secrets' })).toBe(ARN)
		const create = created.calls.find((call) => call.operation === 'CreateSecret')?.body
		expect(create).toMatchObject({ Name: NAME, Description: 'the secrets', SecretString: '{}' })
		expect(JSON.stringify(create)).not.toContain('Tags')
		// Its first version's token is of no run's form, so it is never taken for a run's version.
		expect(JSON.stringify(create)).toMatch(/"ClientRequestToken":"initial-[0-9a-f-]{36}"/)
		// `findSecret` never creates.
		const absent = fakeAws(SECRETS_MANAGER, { DescribeSecret: () => awsError('ResourceNotFoundException') })
		expect(await secretsManagerClient(absent.options).findSecret({ name: NAME, location: LOCATION })).toBeNull()
		expect(absent.calls.map((call) => call.operation)).toEqual(['DescribeSecret'])
	})

	test('a secret another deploy created first is read again; one of another name, account or form is refused', async () => {
		let described = 0
		const raced = fakeAws(SECRETS_MANAGER, {
			DescribeSecret: () => (++described === 1 ? awsError('ResourceNotFoundException') : { ARN, Name: NAME }),
			CreateSecret: () => awsError('ResourceExistsException'),
		})
		expect(await secretsManagerClient(raced.options).ensureSecret({ name: NAME, location: LOCATION, description: 'd' })).toBe(ARN)
		for (
			const answer of [
				{ ARN: ARN.replace('123456789012', '210987654321'), Name: NAME },
				{ ARN: ARN.replace('notes/prod', 'notes/staging'), Name: NAME },
				{ ARN: ARN.replace('-AbC123', '-AbC12'), Name: NAME },
				{ ARN, Name: 'fabrika/apps/other/prod' },
			]
		) {
			const { options } = fakeAws(SECRETS_MANAGER, { DescribeSecret: () => answer })
			await expect(secretsManagerClient(options).findSecret({ name: NAME, location: LOCATION })).rejects.toMatchObject({
				code: 'invalid_answer',
				detail: 'ARN',
			})
		}
		// Scheduled for deletion: it takes no version until restored, so the deploy says so.
		const deleted = fakeAws(SECRETS_MANAGER, { DescribeSecret: () => ({ ARN, Name: NAME, DeletedDate: 1_800_000_000 }) })
		await expect(secretsManagerClient(deleted.options).findSecret({ name: NAME, location: LOCATION })).rejects.toThrow('scheduled for deletion')
	})

	test("writes a run's whole set as its own version, labelled with the run alone, and refuses other values under it", async () => {
		const { options, calls } = fakeAws(SECRETS_MANAGER, { PutSecretValue: () => ({ ARN, Name: NAME, VersionId: RUN, VersionStages: [LABEL] }) })
		await secretsManagerClient(options).putVersion({ secretArn: ARN, versionId: RUN, label: LABEL, values: VALUES })
		expect(calls).toEqual([{
			operation: 'PutSecretValue',
			target: 'secretsmanager.PutSecretValue',
			// The run's label alone, so `AWSCURRENT` stays where it is; the run id is the version's id.
			body: { SecretId: ARN, ClientRequestToken: RUN, SecretString: JSON.stringify(VALUES), VersionStages: [LABEL] },
		}])
		// The same values in another key order make the same text, so a repeat under the run's id is the same version.
		const reordered = fakeAws(SECRETS_MANAGER, { PutSecretValue: () => ({ ARN, Name: NAME, VersionId: RUN }) })
		await secretsManagerClient(reordered.options).putVersion({
			secretArn: ARN,
			versionId: RUN,
			label: LABEL,
			values: { FABRIKA_IAM_RPC_KEY: 'rpc-key', API_TOKEN: 'token-value' },
		})
		expect(reordered.calls[0]?.body).toMatchObject({ SecretString: JSON.stringify(VALUES) })
		// The run's version exists with other values: refused, naming no value.
		const other = fakeAws(SECRETS_MANAGER, { PutSecretValue: () => awsError('ResourceExistsException') })
		const thrown = await secretsManagerClient(other.options).putVersion({ secretArn: ARN, versionId: RUN, label: LABEL, values: VALUES }).then(
			() => null,
			(error: unknown) => error,
		)
		expect(thrown).toMatchObject({ code: 'ResourceExistsException', detail: 'the version holds other values' })
		expect(thrown instanceof Error ? thrown.message : '').not.toContain('token-value')
		// An answer naming another version is no answer about this one.
		const wrong = fakeAws(SECRETS_MANAGER, { PutSecretValue: () => ({ ARN, Name: NAME, VersionId: 'f'.repeat(36) }) })
		await expect(secretsManagerClient(wrong.options).putVersion({ secretArn: ARN, versionId: RUN, label: LABEL, values: VALUES })).rejects
			.toMatchObject({
				code: 'invalid_answer',
			})
	})

	test('lists the labelled versions, never a value, and moves a label by naming the version that holds it', async () => {
		const { options, calls } = fakeAws(SECRETS_MANAGER, {
			ListSecretVersionIds: () => ({
				Versions: [
					{ VersionId: RUN, VersionStages: [LABEL, 'AWSCURRENT'] },
					{ VersionId: 'initial-0f1e2d3c-4b5a-4968-8776-655443322110', VersionStages: ['AWSPREVIOUS'] },
					{ VersionId: '01900000-0000-7000-8000-000000000001' },
				],
			}),
			UpdateSecretVersionStage: () => ({ ARN, Name: NAME }),
		})
		const client = secretsManagerClient(options)
		expect(await client.labelledVersions(ARN)).toEqual([
			{ versionId: RUN, labels: ['AWSCURRENT', LABEL] },
			{ versionId: 'initial-0f1e2d3c-4b5a-4968-8776-655443322110', labels: ['AWSPREVIOUS'] },
		])
		expect(calls[0]?.body).toEqual({ SecretId: ARN, MaxResults: 100, IncludeDeprecated: false })
		await client.moveLabel({ secretArn: ARN, label: 'AWSCURRENT', to: RUN, from: 'initial-0f1e2d3c-4b5a-4968-8776-655443322110' })
		await client.moveLabel({ secretArn: ARN, label: LABEL, to: null, from: RUN })
		expect(calls.slice(1).map((call) => call.body)).toEqual([
			{ SecretId: ARN, VersionStage: 'AWSCURRENT', MoveToVersionId: RUN, RemoveFromVersionId: 'initial-0f1e2d3c-4b5a-4968-8776-655443322110' },
			{ SecretId: ARN, VersionStage: LABEL, RemoveFromVersionId: RUN },
		])
		// AWS refuses a move whose `from` no longer holds the label: the caller reads again.
		const moved = fakeAws(SECRETS_MANAGER, { UpdateSecretVersionStage: () => awsError('InvalidParameterException') })
		await expect(secretsManagerClient(moved.options).moveLabel({ secretArn: ARN, label: 'AWSCURRENT', to: RUN, from: null })).rejects.toBeInstanceOf(
			AwsError,
		)
	})

	test('a reference names one key of one version, and nothing of another form is sent', async () => {
		expect(secretReference(ARN, 'API_TOKEN', RUN)).toBe(`${ARN}:API_TOKEN::${RUN}`)
		expect(SECRET_REFERENCE.test(secretReference(ARN, 'API_TOKEN', RUN))).toBe(true)
		expect(() => secretReference(ARN.slice(0, -7), 'API_TOKEN', RUN)).toThrow('the secret')
		expect(() => secretReference(ARN, 'API-TOKEN', RUN)).toThrow('the key')
		expect(() => secretReference(ARN, 'API_TOKEN', 'short')).toThrow('the version id')

		const { options, calls } = fakeAws(SECRETS_MANAGER, {})
		const client = secretsManagerClient(options)
		await expect(client.putVersion({ secretArn: ARN, versionId: RUN, label: 'AWSCURRENT', values: VALUES })).rejects.toThrow('the label')
		await expect(client.putVersion({ secretArn: ARN, versionId: RUN, label: LABEL, values: { 'NOT A KEY': 'x' } })).rejects.toThrow('a key')
		// Too large for one secret: named by its size, never by its text.
		const large = { BIG: 'v'.repeat(MAX_SECRET_BYTES) }
		const refused = await client.putVersion({ secretArn: ARN, versionId: RUN, label: LABEL, values: large }).then(
			() => '',
			(error: unknown) => String(error),
		)
		expect(refused).toContain('bytes, at most 65536')
		expect(refused).not.toContain('vvvv')
		// Counted in bytes: fewer characters than the bound, but more bytes, is refused before AWS would refuse it.
		const wide = { WIDE: 'ž'.repeat(MAX_SECRET_BYTES / 2) }
		await expect(client.putVersion({ secretArn: ARN, versionId: RUN, label: LABEL, values: wide })).rejects.toThrow('bytes, at most 65536')
		await expect(client.findSecret({ name: 'other/apps/notes', location: LOCATION })).rejects.toThrow('the secret name')
		await expect(client.moveLabel({ secretArn: ARN, label: LABEL, to: null, from: null })).rejects.toThrow('the move')
		expect(calls).toEqual([])
	})
})
