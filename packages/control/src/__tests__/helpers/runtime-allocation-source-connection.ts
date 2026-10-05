import type { SqlDatabase } from '@fabrika/platform'
import {
	GitHubConnectionStore,
	githubManifestStateSecretLabel,
	githubRecoverySecretLabel,
	githubWebhookSecretLabel,
} from '../../github-connection-store'
import { Vault } from '../../vault'

export async function initializeRuntimeAllocationSourceConnection(
	database: SqlDatabase,
	store: GitHubConnectionStore,
	repository: { readonly connectionId: string; readonly owner: string; readonly name: string },
): Promise<void> {
	const id = repository.connectionId, origin = 'https://control.example', principal = 'allocation-fixture-operator'
	const now = Math.floor(Date.now() / 1000)
	const vault = await Vault.create(database, Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64'))
	const stateHash = 'a'.repeat(64)
	await store.beginAttemptWithManifestState({
		id,
		stateHash,
		initiatedBy: principal,
		expectedOrigin: origin,
		desiredOwner: repository.owner,
		desiredAppName: 'allocation-source',
		desiredPublic: false,
		requestedRepositories: [`${repository.owner}/${repository.name}`],
		expiresAt: now + 600,
	}, await vault.prepareSecret('platform', githubManifestStateSecretLabel(id), 'fixture-manifest-state'))
	const claimed = await store.claimCallback(stateHash, principal)
	if (claimed === null) throw new Error('fixture source callback claim failed')
	const recovered = await store.storeSecretAndCheckpoint(
		id,
		claimed.version,
		'exchange_claimed',
		'recovery_stored',
		'recovery',
		await vault.prepareSecret('platform', githubRecoverySecretLabel(id), 'fixture-external-github-credentials'),
	)
	if (recovered === null) throw new Error('fixture source recovery checkpoint failed')
	const written = await store.checkpoint(id, recovered.version, 'recovery_stored', 'source_bundle_written', { credentialSha256: 'b'.repeat(64) })
	if (written === null) throw new Error('fixture source bundle checkpoint failed')
	const activated = await store.checkpoint(id, written.version, 'source_bundle_written', 'source_activated', {
		appId: '123',
		appSlug: 'allocation-source',
		appHtmlUrl: 'https://github.com/apps/allocation-source',
	})
	if (activated === null) throw new Error('fixture source activation checkpoint failed')
	const webhook = await store.storeSecretAndCheckpoint(
		id,
		activated.version,
		'source_activated',
		'webhook_secret_stored',
		'webhook',
		await vault.prepareSecret('platform', githubWebhookSecretLabel(id), 'fixture-external-github-webhook-key'),
	)
	if (webhook === null) throw new Error('fixture source webhook checkpoint failed')
	const configured = await store.checkpoint(id, webhook.version, 'webhook_secret_stored', 'webhook_configured')
	if (configured === null) throw new Error('fixture source webhook configuration failed')
	const verified = await store.checkpoint(id, configured.version, 'webhook_configured', 'configuration_verified')
	if (verified === null) throw new Error('fixture source verification checkpoint failed')
	const installing = await store.discardRecoveryAndCheckpoint(id, verified.version)
	if (installing === null) throw new Error('fixture source installation checkpoint failed')
	const connection = await store.publishConnection({
		attemptId: id,
		expectedVersion: installing.version,
		webhookUrl: `${origin}/webhooks/github/${encodeURIComponent(id)}`,
		installationId: 1,
		installationAccountLogin: repository.owner,
		installationSelection: 'selected',
		verifiedRepositories: [`${repository.owner}/${repository.name}`],
		verifiedAt: now,
	})
	if (connection === null) throw new Error('fixture source connection publication failed')
}
