// The package resolves as a workspace and names its provider.

import { expect, test } from 'bun:test'
import { GCP_PROVIDER } from '..'

test("the provider's id is the one an authored config and an envelope carry", () => {
	expect(GCP_PROVIDER).toBe('gcp')
})
