/** What each request to reveal kept, by its id: who asked and from which session. */
export const reveals = new Map<string, { readonly person: string; readonly session: string }>()
