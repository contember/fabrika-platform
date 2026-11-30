// The Secrets Manager calls Control makes for an application environment's secrets (ADR-0004): one secret per
// application environment, holding its values as one JSON object. Every run writes its whole set as a version of its
// own, whose id is the run's id, and its task definition names each value by JSON key and that version
// (`secretReference`), so ECS injects exactly the run's values whatever another run writes meanwhile. Nothing is merged
// into an earlier version, so two deploys never write over each other: there is no read-modify-write to make safe.
//
// - No call reads a value: find or create the secret (`DescribeSecret`, `CreateSecret` holding `{}`), write a version,
//   list the versions that carry a label (never a value), move or remove a label. Control is denied `GetSecretValue`;
//   only the environment's execution role reads, by ECS. Control creates the secret rather than the environment's stack,
//   because CloudFormation applies a stack with Control's credentials and may read a secret's value to apply it.
// - A version's label (`fabrika-run-<run id>`) keeps it from being removed: Secrets Manager removes unlabeled versions
//   once a secret has more than 100, sparing those younger than 24 hours. A run's label goes once no revision a rollback
//   may return to reads it. At most 20 labels exist across a secret's versions.
// - `AWSCURRENT` marks the newest successful run's version, for an operator reading the console. Moving it is a
//   compare-and-swap: the move names the version it takes the label from, and AWS refuses it when the label sits on
//   another (a concurrent deploy moved it first).
// - A value never leaves this module in an error or an answer, and is never logged: it travels only in
//   `PutSecretValue`'s body, which CloudTrail does not record.
//
// UNVERIFIED: the operations' input and answer fields and error codes follow Secrets Manager's API reference; in
// particular that `UpdateSecretVersionStage` refuses a `RemoveFromVersionId` that no longer holds the label (the
// compare-and-swap rests on it), and that ECS takes a `valueFrom` naming a JSON key and a version id on Fargate 1.4.

import { z } from 'zod'
import { AwsError, type AwsJsonClient, awsJsonClient, type AwsJsonClientOptions, SECRETS_MANAGER } from './json'

/**
 * A secret's full ARN: the name (letters, digits and `/_+=.@-`) and the six characters Secrets Manager appends. A full
 * ARN, never a partial one, so a task definition names exactly one secret.
 */
export const SECRET_ARN =
	/^arn:aws(?:-[a-z]{1,10}){0,2}:secretsmanager:[a-z]{2,4}(?:-[a-z]{1,10}){1,3}-\d{1,2}:\d{12}:secret:[A-Za-z0-9/_+=.@-]{1,512}-[A-Za-z0-9]{6}$/
/** A version id: what `ClientRequestToken` takes and becomes. A run's id (a UUID) is one. */
export const SECRET_VERSION_ID = /^[A-Za-z0-9-]{32,64}$/
/** A JSON key a task definition names: an environment variable's name. */
const SECRET_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,254}$/
/** A staging label the provider writes or moves. */
const SECRET_LABEL = /^[A-Za-z0-9_.-]{1,256}$/
/** A secret name the provider creates: `fabrika/…`, letters, digits and `/_+=.@-`. */
const SECRET_NAME = /^fabrika\/[A-Za-z0-9/_+=.@-]{1,500}$/
/** A region and an account, as a secret's ARN names them. */
const REGION = /^[a-z]{2,4}(?:-[a-z]{1,10}){1,3}-\d{1,2}$/
const ACCOUNT_ID = /^\d{12}$/
/**
 * A container's reference to one value of one version: `<full ARN>:<JSON key>::<version id>` (no staging label, which
 * ECS takes instead of a version id).
 */
export const SECRET_REFERENCE = new RegExp(
	`^${SECRET_ARN.source.slice(1, -1)}:${SECRET_KEY.source.slice(1, -1)}::${SECRET_VERSION_ID.source.slice(1, -1)}$`,
)
/** The largest secret value Secrets Manager holds (65,536), counted here in bytes of the JSON text's UTF-8. */
export const MAX_SECRET_BYTES = 65_536
/** The most pages `labelledVersions` reads: a secret holds at most 100 versions. */
const MAX_VERSION_PAGES = 5

/** One version of a secret that carries at least one label: its id and its labels, never its value. */
export interface SecretVersion {
	readonly versionId: string
	readonly labels: readonly string[]
}

/** Where a secret lives. */
export interface SecretLocation {
	readonly region: string
	readonly accountId: string
}

export interface SecretsManagerClient {
	/**
	 * The full ARN of the secret `name` at `location`, created holding `{}` (a version holds at least one character) when
	 * there is none. Untagged: Secrets Manager holds no tag write to the call that creates the secret, so Control's role is
	 * granted none, as with a certificate; the name says whose it is. A secret scheduled for deletion is refused: it takes
	 * no version until restored.
	 */
	ensureSecret(
		input: { readonly name: string; readonly location: SecretLocation; readonly description: string },
		signal?: AbortSignal,
	): Promise<string>
	/** The full ARN of the secret `name` at `location`, or `null` when there is none; never creates one. */
	findSecret(input: { readonly name: string; readonly location: SecretLocation }, signal?: AbortSignal): Promise<string | null>
	/**
	 * Writes `values` as the JSON of a new version `versionId` of `secretArn`, labelled `label` alone, so `AWSCURRENT`
	 * stays where it is. The same values again under the same id (in any key order: the text is written in the keys'
	 * order) do nothing at all, labels included, so a caller that needs the label puts it back itself; other values
	 * under it are refused.
	 */
	putVersion(
		input: {
			readonly secretArn: string
			readonly versionId: string
			readonly label: string
			readonly values: Readonly<Record<string, string>>
		},
		signal?: AbortSignal,
	): Promise<void>
	/** The secret's versions that carry a label, each with its labels; never a value. */
	labelledVersions(secretArn: string, signal?: AbortSignal): Promise<readonly SecretVersion[]>
	/**
	 * Moves `label` onto `to`, taking it from `from`, the version that holds it now (`null` when none does); with `to`
	 * `null`, removes it from `from`. AWS refuses a `from` that no longer holds it.
	 */
	moveLabel(
		input: { readonly secretArn: string; readonly label: string; readonly to: string | null; readonly from: string | null },
		signal?: AbortSignal,
	): Promise<void>
}

const describedSchema = z.object({ ARN: z.string(), Name: z.string(), DeletedDate: z.unknown().optional() })
const createdSchema = z.object({ ARN: z.string(), Name: z.string() })
const putSchema = z.object({ VersionId: z.string() })
const listedSchema = z.object({
	Versions: z.array(z.object({ VersionId: z.string(), VersionStages: z.array(z.string()).optional() })).optional(),
	NextToken: z.string().optional(),
})
const movedSchema = z.object({})

/** Refuses an input of another form before anything is sent, naming the argument only. */
function refuse(what: string): never {
	throw new Error(`Secrets Manager: ${what} is not one Secrets Manager takes`)
}

/** The reference a container's secret names: one value (`key`) of one version of the secret. */
export function secretReference(secretArn: string, key: string, versionId: string): string {
	if (!SECRET_ARN.test(secretArn)) refuse('the secret')
	if (!SECRET_KEY.test(key)) refuse('the key')
	if (!SECRET_VERSION_ID.test(versionId)) refuse('the version id')
	return `${secretArn}:${key}::${versionId}`
}

/** `answer`'s ARN when it is the secret `name` at `location`: its name, then the six characters AWS appends. */
function checkedSecretArn(
	operation: string,
	answer: { readonly ARN: string; readonly Name: string },
	name: string,
	location: SecretLocation,
): string {
	const prefix = `arn:aws:secretsmanager:${location.region}:${location.accountId}:secret:${name}-`
	const suffix = answer.ARN.startsWith(prefix) ? answer.ARN.slice(prefix.length) : ''
	if (answer.Name !== name || !/^[A-Za-z0-9]{6}$/.test(suffix) || !SECRET_ARN.test(answer.ARN)) {
		throw new AwsError(operation, 'invalid_answer', 200, null, false, 'ARN')
	}
	return answer.ARN
}

/** The secret `name` at `location` by its full ARN, `null` when there is none; one scheduled for deletion is refused. */
async function describeSecret(json: AwsJsonClient, name: string, location: SecretLocation, signal?: AbortSignal): Promise<string | null> {
	if (!SECRET_NAME.test(name)) refuse('the secret name')
	if (!REGION.test(location.region) || !ACCOUNT_ID.test(location.accountId)) refuse('the location')
	let described: z.infer<typeof describedSchema>
	try {
		described = await json.call('DescribeSecret', { SecretId: name }, describedSchema, signal)
	} catch (error) {
		if (error instanceof AwsError && error.code === 'ResourceNotFoundException') return null
		throw error
	}
	if (described.DeletedDate !== undefined && described.DeletedDate !== null) {
		throw new Error(`aws: the secret ${name} is scheduled for deletion; restore it (RestoreSecret) before the next deploy`)
	}
	return checkedSecretArn('DescribeSecret', described, name, location)
}

/** Secrets Manager at `options.origin`; the client is of the `SECRETS_MANAGER` service by construction. */
export function secretsManagerClient(options: AwsJsonClientOptions): SecretsManagerClient {
	const json = awsJsonClient(SECRETS_MANAGER, options)
	return {
		findSecret: ({ name, location }, signal) => describeSecret(json, name, location, signal),

		async ensureSecret({ name, location, description }, signal) {
			if (description.length > 2048 || [...description].some((character) => character.charCodeAt(0) < 32)) refuse('the description')
			const existing = await describeSecret(json, name, location, signal)
			if (existing !== null) return existing
			try {
				const created = await json.call(
					'CreateSecret',
					{
						Name: name,
						Description: description,
						SecretString: '{}',
						// A raw request names its own token; one of no run's form, so the first version is never taken for a run's.
						ClientRequestToken: `initial-${crypto.randomUUID()}`,
					},
					createdSchema,
					signal,
				)
				return checkedSecretArn('CreateSecret', created, name, location)
			} catch (error) {
				// Another deploy of the environment created it first: the secret is the same one.
				if (!(error instanceof AwsError) || error.code !== 'ResourceExistsException') throw error
				const raced = await describeSecret(json, name, location, signal)
				if (raced === null) throw error
				return raced
			}
		},

		async putVersion({ secretArn, versionId, label, values }, signal) {
			if (!SECRET_ARN.test(secretArn)) refuse('the secret')
			if (!SECRET_VERSION_ID.test(versionId)) refuse('the version id')
			if (!SECRET_LABEL.test(label) || label === 'AWSCURRENT' || label === 'AWSPREVIOUS') refuse('the label')
			for (const key of Object.keys(values)) if (!SECRET_KEY.test(key)) refuse('a key')
			// In the keys' order, so the same values always make the same text: AWS takes a repeat under the same version id
			// only when the text is the same.
			const text = JSON.stringify(Object.fromEntries(Object.keys(values).sort().map((key) => [key, values[key]])))
			// Counted in bytes, never looser than AWS's 64 KB in either reading; named by size only, never by the text.
			const bytes = new TextEncoder().encode(text).byteLength
			if (bytes > MAX_SECRET_BYTES) refuse(`the value (${bytes} bytes, at most ${MAX_SECRET_BYTES})`)
			let put: z.infer<typeof putSchema>
			try {
				put = await json.call(
					'PutSecretValue',
					{ SecretId: secretArn, ClientRequestToken: versionId, SecretString: text, VersionStages: [label] },
					putSchema,
					signal,
				)
			} catch (error) {
				// The run's version exists with other values: a version never changes, so the run cannot be written again.
				if (error instanceof AwsError && error.code === 'ResourceExistsException') {
					throw new AwsError('PutSecretValue', 'ResourceExistsException', error.status, error.requestId, false, 'the version holds other values')
				}
				throw error
			}
			if (put.VersionId !== versionId) throw new AwsError('PutSecretValue', 'invalid_answer', 200, null, false, 'VersionId')
		},

		async labelledVersions(secretArn, signal) {
			if (!SECRET_ARN.test(secretArn)) refuse('the secret')
			const versions: SecretVersion[] = []
			let next: string | undefined
			for (let page = 0; page < MAX_VERSION_PAGES; page++) {
				const listed = await json.call(
					'ListSecretVersionIds',
					{ SecretId: secretArn, MaxResults: 100, IncludeDeprecated: false, ...(next === undefined ? {} : { NextToken: next }) },
					listedSchema,
					signal,
				)
				for (const version of listed.Versions ?? []) {
					if (!SECRET_VERSION_ID.test(version.VersionId)) throw new AwsError('ListSecretVersionIds', 'invalid_answer', 200, null, false, 'VersionId')
					const labels = version.VersionStages ?? []
					if (labels.length > 0) versions.push({ versionId: version.VersionId, labels: [...labels].sort() })
				}
				// A token repeated would read the same page forever.
				if (listed.NextToken !== undefined && listed.NextToken === next) {
					throw new AwsError('ListSecretVersionIds', 'invalid_answer', 200, null, false, 'NextToken')
				}
				next = listed.NextToken
				if (next === undefined || next === '') return versions.sort((a, b) => a.versionId.localeCompare(b.versionId))
			}
			throw new AwsError('ListSecretVersionIds', 'too_many_pages', 200, null, false)
		},

		async moveLabel({ secretArn, label, to, from }, signal) {
			if (!SECRET_ARN.test(secretArn)) refuse('the secret')
			if (!SECRET_LABEL.test(label)) refuse('the label')
			if (to === null && from === null) refuse('the move (neither a version to move to nor one to take from)')
			for (const id of [to, from]) if (id !== null && !SECRET_VERSION_ID.test(id)) refuse('the version id')
			await json.call(
				'UpdateSecretVersionStage',
				{
					SecretId: secretArn,
					VersionStage: label,
					...(to === null ? {} : { MoveToVersionId: to }),
					...(from === null ? {} : { RemoveFromVersionId: from }),
				},
				movedSchema,
				signal,
			)
		},
	}
}
