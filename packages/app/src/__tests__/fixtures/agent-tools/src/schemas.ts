// The brief came by e-mail, the reporter filled in a form and the messages are a chat: written by people outside.
import { untrusted, z } from '@fabrika/app/schema'

export const TaskState = z.enum(['open', 'done'])

/** A schema const takes further checks after the mark. */
const ChatText = untrusted(z.string(), 'chat')

export const ByTask = z.strictObject({ task: z.string().min(1) })
export const TaskList = z.array(z.strictObject({ id: z.string(), state: TaskState, reporter: z.nullable(untrusted(z.string(), 'form')) }))
export const TaskDetail = z.strictObject({
	id: z.string(),
	state: TaskState,
	brief: untrusted(z.string().max(4000), 'email'),
	reporter: z.optional(untrusted(z.string(), 'form')),
	messages: z.array(z.strictObject({ id: z.string(), text: ChatText.max(2000) })),
})
export const SetState = z.strictObject({ task: z.string().min(1), state: TaskState })
export const StateSet = z.strictObject({ id: z.string(), state: TaskState })
export const NewMessage = z.strictObject({ task: z.string().min(1), text: z.string().min(1).max(2000) })
export const MessageId = z.strictObject({ id: z.string() })
