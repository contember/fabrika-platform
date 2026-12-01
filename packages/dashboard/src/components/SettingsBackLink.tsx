import { Link } from '@buzola/router'
import { Icon } from './Icon'

/** The head of a page reached from a Settings tile leads back there. */
export function SettingsBackLink() {
	return (
		<Link to="settings" className="back-link">
			<Icon name="chevron-left" size={14} />
			Settings
		</Link>
	)
}
