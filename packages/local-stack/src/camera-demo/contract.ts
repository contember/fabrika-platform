// The camera demo's application (ADR-0022, "The camera and WebAssembly are opt-ins of the contract"): one public page
// that scans an EAN-13 barcode from live camera video. `declared` opts into the camera and WebAssembly; `undeclared` is
// the same application without them, to show what the default policy refuses.

import { defineApp, defineVocabulary } from '@fabrika/app/contract'

const vocabulary = defineVocabulary({
	app: 'scanner',
	dimensions: {},
	actions: {},
	roles: {},
})

const app = defineApp(vocabulary)

export const declared = app.contract((c) => ({
	scan: c.spa('/', { dir: 'web', access: { public: true } }),
	health: c.health('/healthz'),
	csp: {
		camera: { purpose: 'Scan the EAN barcode of a parcel at the warehouse desk' },
		wasm: { purpose: 'Check the scanned code with the WebAssembly check-digit module' },
	},
}))

export const undeclared = app.contract((c) => ({
	scan: c.spa('/', { dir: 'web', access: { public: true } }),
	health: c.health('/healthz'),
}))
