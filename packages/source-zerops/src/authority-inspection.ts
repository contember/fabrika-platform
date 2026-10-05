import { mutationIdentifier, mutationObject } from './mutation-codecs'
import { SourceMutationError } from './mutation-store'

export interface ZeropsAuthorityInspectionInput {
	readonly dataRegistrationId: string
	readonly publishedSource: { readonly sourceBindingId: string; readonly registrationSha256: string }
	readonly target: {
		readonly appId: string
		readonly environment: string
		readonly datasetId: string
		readonly revisionId: string
		readonly actionId: string
		readonly constraintsDigest: string
	}
	readonly source: { readonly app: string; readonly audience: string }
}

export function parseZeropsAuthorityInspectionInput(value: unknown): ZeropsAuthorityInspectionInput {
	const raw = mutationObject(value, ['dataRegistrationId', 'publishedSource', 'target', 'source'])
	const published = mutationObject(raw['publishedSource'], ['sourceBindingId', 'registrationSha256'])
	const target = mutationObject(raw['target'], ['appId', 'environment', 'datasetId', 'revisionId', 'actionId', 'constraintsDigest'])
	const source = mutationObject(raw['source'], ['app', 'audience'])
	const digest = (value: unknown) => {
		if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new SourceMutationError('refused')
		return value
	}
	return {
		dataRegistrationId: mutationIdentifier(raw['dataRegistrationId']),
		publishedSource: {
			sourceBindingId: mutationIdentifier(published['sourceBindingId']),
			registrationSha256: digest(published['registrationSha256']),
		},
		target: {
			appId: mutationIdentifier(target['appId']),
			environment: mutationIdentifier(target['environment']),
			datasetId: mutationIdentifier(target['datasetId']),
			revisionId: mutationIdentifier(target['revisionId']),
			actionId: mutationIdentifier(target['actionId']),
			constraintsDigest: digest(target['constraintsDigest']),
		},
		source: { app: mutationIdentifier(source['app']), audience: mutationIdentifier(source['audience']) },
	}
}
