import { app } from '../kit-fixture/src/app-kit'

export const relay = app.relay('/upstream', {
	methods: ['GET'],
	actions: ['crm.read'],
	// mistake: a relay reaches the data only through the steps it declares
	steps: {},
}).handle(() => new Response(null))
