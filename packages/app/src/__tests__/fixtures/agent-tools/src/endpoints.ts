import { app } from './app-kit'
import { ByTask, MessageId, NewMessage, SetState, StateSet, TaskDetail, TaskList } from './schemas'

const stateOf = (state: string): 'open' | 'done' => (state === 'done' ? 'done' : 'open')

export const tasks = app.group({ callers: ['human', 'agent'] }, (r) => ({
	list: r.query({
		output: TaskList,
		access: { action: 'work.read', over: 'project' },
		mcp: { name: 'tasks_list', description: 'Lists the tasks of every project you can see: id, state and who reported each.' },
	})
		.handle(async ({ ctx }) => {
			const { items } = await ctx.db.within.tasks.list()
			return items.map((task) => ({ id: task.id, state: stateOf(task.state), reporter: task.reporter }))
		}),
	get: r.query({
		input: ByTask,
		output: TaskDetail,
		access: { action: 'work.read', on: 'task', from: 'task' },
		http: { method: 'GET' },
		mcp: { name: 'get_task', description: 'Reads one task: its brief, its state and its messages.' },
	})
		.handle(async ({ ctx }) => {
			const task = await ctx.db.target.get()
			const { items } = await ctx.db.target.messages.list()
			return {
				id: task.id,
				state: stateOf(task.state),
				brief: task.brief,
				...(task.reporter === null ? {} : { reporter: task.reporter }),
				messages: items.map((message) => ({ id: message.id, text: message.text })),
			}
		}),
	setState: r.mutation({
		input: SetState,
		output: StateSet,
		access: { action: 'work.write', on: 'task', from: 'task' },
		mcp: { name: 'set_task_state', description: 'Moves a task to another state.', destructive: false, idempotent: true },
	})
		.handle(async ({ input, ctx }) => {
			const task = await ctx.db.target.update({ state: input.state })
			return { id: task.id, state: input.state }
		}),
	addMessage: r.mutation({
		input: NewMessage,
		output: MessageId,
		access: { action: 'work.write', on: 'task', from: 'task' },
		mcp: { name: 'add_message', description: "Adds a message to a task's chat." },
	})
		.handle(async ({ input, ctx }) => ({ id: (await ctx.db.target.messages.insert({ text: input.text })).id })),
	/** An agent may call it, and it is no tool. */
	count: r.query({ output: MessageId, access: { action: 'work.read', over: 'project' } })
		.handle(async ({ ctx }) => ({ id: String((await ctx.db.within.tasks.list()).items.length) })),
}))
