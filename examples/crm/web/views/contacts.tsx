// The contacts of every company the person can see, one contact with its calls, and the dialogs that create and edit.

import { Can, useInfiniteQuery, useMutation, useQuery } from '@fabrika/app/react'
import { Button, Card, type Column, Columns, DataTable, Field, FieldList, FormDialog, Input, PageHeader, Select, useForm } from '@fabrika/ui'
import { type ReactNode, useState } from 'react'
import { z } from 'zod/v4'
import { api, type Company, type Contact } from '../api'
import { orNull, orOmitted } from '../format'
import { href, Link } from '../routes'
import { describe, Loaded, tableState, useCompanies, useReport } from './common'
import { ActivityLog } from './deal'

// What the person types, as the input `contacts.create` takes: a field left empty is left out.
const NewContactForm = z.object({
	companyId: z.string().min(1, 'Choose a company'),
	name: z.string().trim().min(1, 'Enter a name').max(200),
	email: z.string().trim().max(500).transform(orOmitted),
	phone: z.string().trim().max(500).transform(orOmitted),
})

function NewContact({ open, onClose, companies }: { readonly open: boolean; readonly onClose: () => void; readonly companies: readonly Company[] }) {
	const create = useMutation(api.contacts.create)
	const form = useForm(NewContactForm, { companyId: '', name: '', email: '', phone: '' })
	const report = useReport()
	const close = () => {
		create.reset()
		onClose()
	}
	return (
		<FormDialog
			open={open}
			title="New contact"
			form={form}
			submitLabel="Create contact"
			error={create.error === null ? null : describe(create.error)}
			onClose={close}
			onSubmit={async (input) => {
				const outcome = await create.mutate(input)
				if (!outcome.ok) return
				report(outcome, 'Contact created')
				close()
			}}
		>
			<Field label="Company" required {...form.field('companyId')}>
				<Select placeholder="Choose a company" options={companies.map((company) => ({ value: company.id, label: company.name }))} />
			</Field>
			<Field label="Name" required {...form.field('name')}>
				<Input autoComplete="off" />
			</Field>
			<Field label="Email" {...form.field('email')}>
				<Input type="email" />
			</Field>
			<Field label="Phone" {...form.field('phone')}>
				<Input type="tel" />
			</Field>
		</FormDialog>
	)
}

export function Contacts(): ReactNode {
	const contacts = useInfiniteQuery(api.contacts.list, {})
	const { companies, name } = useCompanies()
	const [creating, setCreating] = useState(false)
	const columns: readonly Column<Contact>[] = [
		{
			key: 'name',
			header: 'Name',
			grow: true,
			rowLink: true,
			cell: (contact) => <Link to="contact" params={{ id: contact.id }}>{contact.name}</Link>,
			secondary: (contact) => contact.email,
		},
		{ key: 'company', header: 'Company', cell: (contact) => name(contact.companyId) },
		{ key: 'phone', header: 'Phone', cell: (contact) => contact.phone ?? '' },
	]
	return (
		<>
			<PageHeader
				title="Contacts"
				lead="The people at the companies in your orgs."
				actions={
					<Can action="crm.write">
						<Button variant="primary" onClick={() => setCreating(true)}>New contact</Button>
					</Can>
				}
			/>
			<DataTable
				caption="Contacts"
				columns={columns}
				rows={contacts.items}
				rowKey={(contact) => contact.id}
				{...tableState(contacts)}
				empty="No contacts yet."
			/>
			<NewContact open={creating} onClose={() => setCreating(false)} companies={companies} />
		</>
	)
}

// What the person types, as the input `contacts.edit` takes: a field left empty clears it.
const EditContactForm = z.object({
	name: z.string().trim().min(1, 'Enter a name').max(200),
	email: z.string().trim().max(500).transform(orNull),
	phone: z.string().trim().max(500).transform(orNull),
})

function EditContact({ contact, open, onClose }: { readonly contact: Contact; readonly open: boolean; readonly onClose: () => void }) {
	const edit = useMutation(api.contacts.edit)
	const form = useForm(EditContactForm, { name: contact.name, email: contact.email ?? '', phone: contact.phone ?? '' }, { version: contact.version })
	const report = useReport()
	const close = () => {
		edit.reset()
		onClose()
	}
	return (
		<FormDialog
			open={open}
			title="Edit contact"
			form={form}
			error={edit.error === null ? null : describe(edit.error)}
			onClose={close}
			onSubmit={async (values) => {
				const outcome = await edit.mutate({ id: contact.id, ...values, expectVersion: form.version })
				if (!outcome.ok) return
				report(outcome, 'Contact saved')
				close()
			}}
		>
			<Field label="Name" required {...form.field('name')}>
				<Input />
			</Field>
			<Field label="Email" {...form.field('email')}>
				<Input type="email" />
			</Field>
			<Field label="Phone" {...form.field('phone')}>
				<Input type="tel" />
			</Field>
		</FormDialog>
	)
}

function ContactActivity({ contact }: { readonly contact: Contact }) {
	const activities = useInfiniteQuery(api.activities.ofContact, { contactId: contact.id }, { pages: 'all' })
	const log = useMutation(api.activities.logContact)
	const report = useReport()
	return (
		<ActivityLog
			activities={activities.items}
			pending={log.pending}
			error={log.error === null ? null : describe(log.error)}
			placeholder="What did you talk about?"
			label="Log call"
			onLog={async (body) => {
				const outcome = await log.mutate({ contactId: contact.id, kind: 'call', body })
				if (outcome.ok) report(outcome, 'Call logged')
				return outcome.ok
			}}
		/>
	)
}

function ContactScreen({ contact }: { readonly contact: Contact }) {
	const company = useQuery(api.companies.get, { id: contact.companyId })
	const [editing, setEditing] = useState(false)
	return (
		<>
			<PageHeader
				title={contact.name}
				back={{ href: href('contacts'), label: 'Contacts' }}
				lead={company.status === 'success' ? company.data.name : undefined}
				actions={
					<Can action="crm.write">
						<Button onClick={() => setEditing(true)}>Edit</Button>
					</Can>
				}
			/>
			<Columns>
				<ContactActivity contact={contact} />
				<Card title="Details">
					<FieldList
						items={[
							{ label: 'Company', value: company.status === 'success' ? company.data.name : null },
							{ label: 'Email', value: contact.email },
							{ label: 'Phone', value: contact.phone },
						]}
					/>
				</Card>
			</Columns>
			<EditContact contact={contact} open={editing} onClose={() => setEditing(false)} />
		</>
	)
}

export function ContactView({ id }: { readonly id: string }): ReactNode {
	const contact = useQuery(api.contacts.get, { id })
	return <Loaded query={contact}>{(found) => <ContactScreen contact={found} />}</Loaded>
}
