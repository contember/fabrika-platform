import type { AccessTokenClaims } from '@fabrika/auth-core'
import { sessionUsable } from './auth'
import type { Services } from './services'

export async function interactiveSession(services: Services, claims: AccessTokenClaims) {
	if (claims.ptype !== 'user' || claims.authentication?.kind !== 'session' || claims.app !== claims.aud) return null
	const session = await services.repositories.sessions.getActiveSessionById(claims.authentication.sessionId)
	return session !== null && session.principal_id === claims.sub && (session.app === null || session.app === claims.app)
			&& sessionUsable(session, services.config)
		? session
		: null
}
