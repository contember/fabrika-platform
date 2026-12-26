// A number marked untrusted(): only a text can hold an instruction.
import { untrusted } from '@fabrika/app/schema'
import { z } from 'zod/v4'

export const Row = z.strictObject({
	// mistake:
	amount: untrusted(z.number(), 'form'),
})
