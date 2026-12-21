import { app } from '../kit-fixture/src/app-kit'
import { authorize } from '../kit-fixture/src/relay'

export const relay = app.relay('/upstream', {
	// mistake: a relay serves DELETE, GET, PATCH, POST and PUT only
	methods: ['HEAD'],
	actions: ['crm.read'],
	steps: { authorize },
}).handle(() => new Response(null))
