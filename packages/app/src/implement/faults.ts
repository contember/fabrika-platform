// The framework's own failures. The envelope of every 5xx is fixed (`dispatch.ts`'s `errorResponse`), and a server
// log names only the fault's reason and its catalog text (`failures.ts`): the message may quote request data.

/** Why the framework failed a request, as a closed catalog with the fixed text a log may print. */
export const SERVER_FAULTS = {
	iam_unavailable: 'IAM could not be reached or could not complete the operation',
	delegation_missing: "a membership endpoint was reached without the proxy's delegation grant",
	iam_answer_mismatch: 'IAM answered for another scope or principal than the request asked for',
	iam_answer_unlabelled: "IAM answered a member without a label where the member directory's dimension shows labels",
	link_mount: 'the endpoint asked for a link of a mount it does not issue',
	directory_unlocated: "no table locates the value of the member directory's dimension that the endpoint's object lies in",
	facility_unbound: 'a facility the endpoint needs (assets, data layer, framework tables or IAM transport) was not bound at boot',
	push_key_missing: 'a subscription was to be recorded, and the environment holds no VAPID key to compare its key with',
	live_unavailable:
		'a page asked for a live connection, and this runtime has no hub, or one that does not hear its siblings; the page refreshes by the clock',
	live_scope_too_wide: 'a query answered from more places than its page can be told of; narrow it by ctx.live.nodes or say live: false',
	endpoint_decision_missing: "the request did not carry the proxy's endpoint decision",
	endpoint_decision_mismatch: 'the proxy applied other rules than this version serves the endpoint with',
	key_set_unavailable: 'the IAM key set could not be fetched; nothing was checked',
	output_refused: 'the handler returned a value its output schema refuses',
	contract_inconsistent: 'the compiled endpoint misses what its kind needs (a path parameter, a body limit or a capability kind)',
	webhook_binding_mismatch: "a webhook binding reaches another dimension than the webhook's",
	webhook_unverifiable: 'a webhook verifies a signature over its public URL (Twilio), and the environment has no FABRIKA_APP_ORIGIN',
	webhook_claim_lost: "a delivery's claim expired and another copy of the delivery took it over before this one committed; nothing it wrote is kept",
	workload_unauthorized: "the workload's key or token does not carry the authority its declaration needs",
	terminal_refused: "IAM refused the application's own credential for an identification at a terminal",
	request_cancelled: 'the request was cancelled or outlived its budget before its transaction committed; nothing it wrote is kept',
	request_identity_unsupported: "a keyed request's input holds a value that has no identity (not plain data, or a file it did not upload)",
	request_receipt_too_large: "a keyed request's output is larger than a receipt keeps; nothing it wrote is kept",
	file_object_missing: "a file's object is missing from storage",
	file_object_mismatch: "a file's object has another size than its row records",
	file_key_taken: "a new file's object key already held an object this upload did not write",
	file_kind_unknown: 'ctx.files.put or a file field named a file kind the contract does not declare',
	file_put: 'ctx.files.put was called without the options it takes ({ type, name? })',
	file_output_kind: 'the handler answered a file of another kind than its output declares',
	file_sweep_failed: "the sweep could not delete a removed or orphaned file's object or row; the next run retries it",
	challenge_unavailable: "a form's challenge provider could not be reached in time or did not answer as it documents",
	challenge_misconfigured: "a form's challenge provider refused the application's secret",
	attachment_rows: 'the handler returned more rows than its attachment declares (maxRows)',
	attachment_cell: 'a cell of the attachment is longer than one cell may hold',
	attachment_size: 'the encoded attachment is larger than it declares (maxBytes); no body was sent',
	redirect_refused:
		"the handler redirected to a target that is neither its own origin's path, an origin its redirect() lists, nor a URL a verified token of the request carries",
	schema_unapproved: 'a schema the application evaluated has another shape than its approved contract holds for the endpoint',
	token_claims_refused: "the claims a site signed are not what the token purpose's claims schema admits",
	token_keys_missing: 'a site signed a token, and the environment holds no token key',
	caller_ambiguous: "the caller's table holds more than one row for the signed-in person's principal id",
	caller_column: "a refusal of defineApp's caller names a column the caller's row does not hold",
	url_unbuildable:
		'ctx.url named no procedure of the contract, passed a parameter its HTTP shape does not read, or the environment has no public origin',
	relay_elsewhere: 'a request selected a relay row on a runtime that does not serve relays (on Cloudflare the application Worker serves them)',
	relay_answer: 'a relay handler answered something other than a Response',
	step_output_unencodable:
		"a relay step's output does not survive JSON as its answer carries it (undefined, or a value JSON changes into one its output schema refuses); nothing it wrote is kept",
	step_output_too_large: "a relay step's output is larger than its answer may carry back to the relay's Worker; nothing it wrote is kept",
	step_wire:
		"a relay step's call failed outside the step: its input is no plain JSON value or too large to send, or, between the Worker and the environment's object, the call failed or its answer was too large or unreadable",
} as const

export type ServerFaultReason = keyof typeof SERVER_FAULTS

/**
 * A failure the framework itself describes. Its message is for the author's own run (`revealHandlerErrors`), never the
 * response or a log.
 */
export class ServerFault extends Error {
	override readonly name = 'ServerFault'
	readonly reason: ServerFaultReason
	readonly status: number

	constructor(reason: ServerFaultReason, message: string, status = 500) {
		super(message)
		this.reason = reason
		this.status = status
	}
}
