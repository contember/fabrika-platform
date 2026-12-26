import type { ApplicationJurisdictionException } from '../../lib/api'
import { exceptionWording } from '../../lib/jurisdiction'
import { Icon } from '../Icon'
import { Status } from '../Status'
import { Table } from '../Table'

/** The exceptions from the data jurisdiction the application's environments rely on; nothing without one. */
export function JurisdictionExceptionsSection({ exceptions }: { exceptions: readonly ApplicationJurisdictionException[] }) {
	if (exceptions.length === 0) return null
	return (
		<section>
			<div className="section-head">
				<Icon name="globe" size={15} />
				<h2>Exceptions from the data jurisdiction</h2>
			</div>
			<Table
				colSpan={4}
				head={
					<tr>
						<th>Env</th>
						<th>What</th>
						<th className="grow">Reason</th>
						<th>End</th>
					</tr>
				}
			>
				{exceptions.map((exception) => {
					const { lamp, text } = exceptionWording(exception)
					return (
						<tr key={`${exception.env} ${exception.resource}`}>
							<td>{exception.env}</td>
							<td>
								<code>{exception.resource}</code>
							</td>
							<td>{exception.reason}</td>
							<td className="nowrap">
								<Status lamp={lamp}>{text}</Status>
							</td>
						</tr>
					)
				})}
			</Table>
		</section>
	)
}
