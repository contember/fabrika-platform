import { z } from 'zod'
import { parseDeliveryAutomationSubject, parseDeliveryPublishedRevision, parseDeliverySourceObservation } from '../../control-contract/src/index'
import { connectedRevisionReceiptSchema } from '../../control/src/db/revision-source-enrollments'
import type { HostedPublishedDeploymentEvidence } from './hosted-cloudflare-artifacts'
import { BuilderError } from './model'

export function parseHostedPublishedDeploymentEvidence(value: unknown): HostedPublishedDeploymentEvidence {
	if (new TextEncoder().encode(JSON.stringify(value)).byteLength > 2_000_000) throw refused()
	const parsed = z.object({
		runId: z.string().uuid(),
		connected: z.unknown(),
		publication: z.unknown().transform(parseDeliveryPublishedRevision),
		subject: z.unknown().transform(raw => {
			const subject = parseDeliveryAutomationSubject(raw)
			if (subject.kind !== 'deploy') throw refused()
			return subject
		}),
		observation: z.unknown().transform(parseDeliverySourceObservation),
		mergedFiles: z.array(z.object({ path: z.string().min(1), content: z.string() }).strict()).max(256)
			.refine(files => new Set(files.map(file => file.path)).size === files.length),
	}).strict().parse(value)
	return { ...parsed, connected: connectedRevisionReceiptSchema.parse(parsed.connected) }
}

function refused(): BuilderError {
	return new BuilderError('Cloudflare artifact custody refused or preparation outcome unknown.', 409)
}
