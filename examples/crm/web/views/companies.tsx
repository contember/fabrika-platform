// The companies of the person's orgs, the dialog that creates one in an org they manage, and one company with whoever else
// has it open.

import { Can, useInfiniteQuery, useMutation, usePresence, useQuery } from '@fabrika/app/react'
import {
	Button,
	Card,
	type Column,
	DataTable,
	Dialog,
	Field,
	FieldList,
	Form,
	FormActions,
	Input,
	PageHeader,
	PresenceAvatars,
	Select,
	TypingLine,
} from '@fabrika/ui'
import { type ReactNode, useState } from 'react'
import { api, type Company, companyRoom } from '../api'
import { orNull, orOmitted, text } from '../format'
import { href, Link } from '../routes'
import { describe, Loaded, tableState, useReport } from './common'

function NewCompany({ open, onClose }: { readonly open: boolean; readonly onClose: () => void }) {
	const orgs = useQuery(api.orgs.mine)
	const create = useMutation(api.companies.create)
	const report = useReport()
	const close = () => {
		create.reset()
		onClose()
	}
	const submit = async (form: FormData) => {
		const outcome = await create.mutate({ orgId: text(form, 'orgId'), name: text(form, 'name'), website: orOmitted(text(form, 'website')) })
		if (!outcome.ok) return
		report(outcome, 'Company created')
		close()
	}
	const options = orgs.status === 'success' ? orgs.data.orgs.map((org) => ({ value: org, label: org })) : []
	return (
		<Dialog open={open} title="New company" onClose={close}>
			<Form onSubmit={(form) => void submit(form)} error={create.error === null ? null : describe(create.error)} aria-label="New company">
				<Field label="Org" name="orgId" required>
					<Select name="orgId" placeholder="Choose an org" options={options} />
				</Field>
				<Field label="Name" name="name" required>
					<Input name="name" autoComplete="off" />
				</Field>
				<Field label="Website" name="website">
					<Input name="website" type="url" placeholder="https://" />
				</Field>
				<FormActions>
					<Button variant="ghost" onClick={close}>Cancel</Button>
					<Button type="submit" variant="primary" loading={create.pending}>Create company</Button>
				</FormActions>
			</Form>
		</Dialog>
	)
}

export function Companies(): ReactNode {
	const companies = useInfiniteQuery(api.companies.list, {})
	const [creating, setCreating] = useState(false)
	const columns: readonly Column<Company>[] = [
		{ key: 'name', header: 'Name', grow: true, cell: (company) => <Link to="company" params={{ id: company.id }}>{company.name}</Link> },
		{
			key: 'website',
			header: 'Website',
			cell: (company) => company.website === null ? '' : <a href={company.website} target="_blank" rel="noreferrer">{company.website}</a>,
		},
		{ key: 'org', header: 'Org', cell: (company) => company.orgId },
	]
	return (
		<>
			<PageHeader
				title="Companies"
				lead="The accounts your orgs sell to."
				actions={
					<Can action="crm.write">
						<Button variant="primary" onClick={() => setCreating(true)}>New company</Button>
					</Can>
				}
			/>
			<DataTable
				caption="Companies"
				columns={columns}
				rows={companies.items}
				rowKey={(company) => company.id}
				{...tableState(companies)}
				empty="No companies yet."
			/>
			<NewCompany open={creating} onClose={() => setCreating(false)} />
		</>
	)
}

function EditCompany({ company, open, onClose, onTyping }: {
	readonly company: Company
	readonly open: boolean
	readonly onClose: () => void
	readonly onTyping: () => void
}) {
	const edit = useMutation(api.companies.edit)
	const report = useReport()
	// Somebody else may save while this person types: what they typed stays, and the first save says what happened. The next
	// one is over what is there now, and leaves alone what this person did not touch.
	const [started] = useState(company)
	const close = () => {
		edit.reset()
		onClose()
	}
	const submit = async (form: FormData) => {
		const over = edit.error?.kind === 'conflict' ? company : started
		const [name, website] = [text(form, 'name'), orNull(text(form, 'website'))]
		const outcome = await edit.mutate({
			id: company.id,
			name: name === started.name ? over.name : name,
			website: website === started.website ? over.website : website,
			expectVersion: over.version,
		})
		if (!outcome.ok) return
		report(outcome, 'Company saved')
		close()
	}
	return (
		<Dialog open={open} title="Edit company" onClose={close}>
			<Form
				onSubmit={(form) => void submit(form)}
				error={edit.error === null ? null : describe(edit.error)}
				aria-label="Edit company"
			>
				<Field label="Name" name="name" required>
					<Input name="name" defaultValue={company.name} onChange={onTyping} />
				</Field>
				<Field label="Website" name="website">
					<Input name="website" type="url" defaultValue={company.website ?? ''} onChange={onTyping} />
				</Field>
				<FormActions>
					<Button variant="ghost" onClick={close}>Cancel</Button>
					<Button type="submit" variant="primary" loading={edit.pending}>Save</Button>
				</FormActions>
			</Form>
		</Dialog>
	)
}

function CompanyScreen({ company }: { readonly company: Company }) {
	const members = useQuery(api.orgs.members, { orgId: company.orgId })
	const { others, set } = usePresence(companyRoom, { companyId: company.id })
	const [editing, setEditing] = useState(false)
	// Each time it is opened the form starts from what the company is then.
	const [opened, setOpened] = useState(0)
	const openEdit = () => {
		setOpened(opened + 1)
		setEditing(true)
	}
	const labels = new Map(members.status === 'success' ? members.data.items.map(({ principalId, label }) => [principalId, label]) : [])
	const people = others.map(({ principal, state }) => ({ id: principal, name: labels.get(principal) ?? 'Somebody', active: state.typing }))
	return (
		<>
			<PageHeader
				title={company.name}
				back={{ href: href('companies'), label: 'Companies' }}
				actions={
					<>
						<PresenceAvatars label="Also looking at this company" people={people} activeLabel="editing" />
						<Can action="crm.write">
							<Button onClick={openEdit}>Edit</Button>
						</Can>
					</>
				}
			/>
			<TypingLine names={people.filter(({ active }) => active).map(({ name }) => name)} />
			<Card title="Details">
				<FieldList items={[{ label: 'Org', value: company.orgId }, { label: 'Website', value: company.website }]} />
			</Card>
			<EditCompany key={opened} company={company} open={editing} onClose={() => setEditing(false)} onTyping={() => set({ typing: true })} />
		</>
	)
}

export function CompanyView({ id }: { readonly id: string }): ReactNode {
	const company = useQuery(api.companies.get, { id })
	return <Loaded query={company}>{(found) => <CompanyScreen company={found} />}</Loaded>
}
