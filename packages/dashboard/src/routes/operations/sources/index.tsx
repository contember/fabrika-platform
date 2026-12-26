import { createPage } from '@buzola/router'
import { reloadable } from '../../../components/Reloadable'
import { SettingsBackLink } from '../../../components/SettingsBackLink'
import { operationsClient } from '../../../operations/client'
import { SourcesView } from '../../../operations/views/Sources'

export default createPage()
	.loader(async () => ({ sources: await operationsClient.sources() }))
	.route('/operations/sources')
	.render(reloadable(({ data }) => (
		<>
			<div className="page-head">
				<SettingsBackLink />
				<h1>Telemetry sources</h1>
				<p className="hint">Applications, environments and services known to Operations.</p>
			</div>
			<SourcesView sources={data.sources.items} />
		</>
	)))
