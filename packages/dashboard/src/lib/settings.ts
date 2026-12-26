import type { IconName } from '../components/Icon'
import type { NavPage } from './console-access'

/** A page set once and rarely changed: reached from the Settings page's tiles, not from the rail. */
export interface SettingsPage {
	readonly to: NavPage
	readonly title: string
	readonly description: string
	readonly icon: IconName
	/** The path the page lives under; it keeps its address so links and bookmarks still open it. */
	readonly match: string
}

export interface SettingsGroup {
	readonly label: string
	readonly pages: readonly SettingsPage[]
}

export const SETTINGS_GROUPS: readonly SettingsGroup[] = [
	{
		label: 'Delivery',
		pages: [
			{ to: 'namespaces', title: 'Namespaces', description: 'The runtime boundaries applications are placed into', icon: 'bay', match: '/namespaces' },
			{
				to: 'settings/backups',
				title: 'Provider backups',
				description: "The provider's own backups of each database, and what it does not back up",
				icon: 'history',
				match: '/settings/backups',
			},
			{
				to: 'settings/jurisdiction',
				title: 'Data jurisdiction',
				description: 'Where the data must lie, where it lies, and the exceptions',
				icon: 'globe',
				match: '/settings/jurisdiction',
			},
			{
				to: 'settings/source',
				title: 'Source connection',
				description: 'The GitHub App that gives deploys access to repositories',
				icon: 'link',
				match: '/settings/source',
			},
		],
	},
	{
		label: 'Access',
		pages: [
			{
				to: 'settings/branding',
				title: 'Branding',
				description: "The client's logo on sign-in and error pages",
				icon: 'medal',
				match: '/settings/branding',
			},
			{
				to: 'settings/passwords',
				title: 'Password policy',
				description: 'The minimum length of every password',
				icon: 'key',
				match: '/settings/passwords',
			},
			{
				to: 'settings/email-sign-in',
				title: 'Sign-in by e-mail',
				description: 'Who signs in with a link or a code instead of a password',
				icon: 'mail',
				match: '/settings/email-sign-in',
			},
			{
				to: 'settings/provisioning',
				title: 'Provisioning',
				description: 'The identity provider that creates and removes people',
				icon: 'users',
				match: '/settings/provisioning',
			},
			{
				to: 'access/external-apps',
				title: 'External applications',
				description: 'Applications outside the installation that sign people in',
				icon: 'external',
				match: '/access/external-apps',
			},
		],
	},
	{
		label: 'Operations',
		pages: [
			{
				to: 'operations/sources',
				title: 'Telemetry sources',
				description: 'The applications and services that report errors, with their health checks and alerts',
				icon: 'alert',
				match: '/operations/sources',
			},
		],
	},
]

export const SETTINGS_PAGES: readonly SettingsPage[] = SETTINGS_GROUPS.flatMap((group) => group.pages)
