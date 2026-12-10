// The CRM's own icons: the kit ships none, an application passes inline SVGs that draw in `currentColor`.

import type { ReactNode } from 'react'

function Icon({ children }: { readonly children: ReactNode }): ReactNode {
	return (
		<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
			{children}
		</svg>
	)
}

export const PipelineIcon = (): ReactNode => (
	<Icon>
		<path d="M2 3h3v10H2zM6.5 3h3v7h-3zM11 3h3v4h-3z" />
	</Icon>
)

export const DealIcon = (): ReactNode => (
	<Icon>
		<path d="M2.5 5.5h11v8h-11zM5.5 5.5v-2h5v2M2.5 9h11" />
	</Icon>
)

export const CompanyIcon = (): ReactNode => (
	<Icon>
		<path d="M3 14V2.5h6V14M9 6h4v8M1.5 14h13M5 5h2M5 8h2M5 11h2" />
	</Icon>
)

export const ContactIcon = (): ReactNode => (
	<Icon>
		<path d="M8 8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM3 14c.5-2.5 2.5-4 5-4s4.5 1.5 5 4" />
	</Icon>
)

export const TaskIcon = (): ReactNode => (
	<Icon>
		<path d="M2.5 2.5h11v11h-11zM5.5 8l2 2 3-4" />
	</Icon>
)

export const NotFoundIcon = (): ReactNode => (
	<Icon>
		<path d="M7 12.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11zM11 11l3.5 3.5M5.5 5.5l3 3M8.5 5.5l-3 3" />
	</Icon>
)
