import { parseAppEnvironmentId } from '@fabrika/auth-core'
import type { AppDto } from '@fabrika/iam-contract'
import { createContext, type ReactNode, useContext, useEffect, useState } from 'react'
import { api } from './api'

/** IAM application id → the display name its schema declares. An app that declares none is absent. */
export type AppNames = ReadonlyMap<string, string>

const AppNamesContext = createContext<AppNames>(new Map())

export function appNames(apps: readonly AppDto[]): AppNames {
	const names = new Map<string, string>()
	for (const app of apps) {
		if (app.displayName !== null) names.set(app.id, app.displayName)
	}
	return names
}

/** The registered apps' names, read once for the Access plane; until IAM answers, and if it fails, every app shows its id. */
export function useLoadedAppNames(): AppNames {
	const [names, setNames] = useState<AppNames>(new Map())
	useEffect(() => {
		let cancelled = false
		api.apps.list()
			.then((apps) => {
				if (!cancelled) setNames(appNames(apps.items))
			})
			.catch(() => {})
		return () => {
			cancelled = true
		}
	}, [])
	return names
}

export function AppNamesProvider({ names, children }: { names: AppNames; children: ReactNode }) {
	return <AppNamesContext.Provider value={names}>{children}</AppNamesContext.Provider>
}

export function useAppNames(): AppNames {
	return useContext(AppNamesContext)
}

/** A select option has no tooltip, so a named app carries its id in the label. */
export function appOptionLabel(app: AppDto): string {
	return app.displayName === null ? app.id : `${app.displayName} (${app.id})`
}

/**
 * The app's display name, or its id when it declares none. An application's IAM app is one per environment and each
 * declares the same name, so a named one keeps its environment: `Field Service · prod`.
 */
export function appText(names: AppNames, app: string): string {
	const name = names.get(app)
	if (name === undefined) return app
	const environment = parseAppEnvironmentId(app)
	return environment === null ? name : `${name} · ${environment.env}`
}

/** The app as a person reads it; a named app keeps its id in the tooltip. */
export function AppName({ app }: { app: string }) {
	const names = useAppNames()
	return names.has(app) ? <span title={app}>{appText(names, app)}</span> : <>{app}</>
}
