import { createHash } from 'node:crypto'
import type { ZeropsArtifactSourceDescriptor } from '../../manifest'

const contents = '# original source identity\r\nzerops: [{setup: api}]\r\n'
export const SOURCE_DESCRIPTOR: ZeropsArtifactSourceDescriptor = {
	path: 'zerops.yaml',
	contents,
	sha256: createHash('sha256').update(contents).digest('hex'),
}
export const CANONICAL_DESCRIPTOR = 'zerops:\n  - setup: api\n'
