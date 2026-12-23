// The source of an installation's images where the operator's command uploads it: the release's commit from the operator's
// checkout (`git archive`), never its working tree, so an uncommitted change or a file left beside the sources is not in it.

/** The commit as a gzipped tar with its files at the root, and one more file beside them when there is one. */
export type ReleaseArchive = (
	commitSha: string,
	extra: { readonly name: string; readonly text: string } | null,
	signal: AbortSignal,
) => Promise<Uint8Array>

/** Archives of the repository checked out in `directory`. */
export const releaseArchive = (directory: string): ReleaseArchive => async (commitSha, extra, signal) => {
	const added = extra === null ? [] : [`--add-virtual-file=${extra.name}:${extra.text}`]
	// Without the operator's own line endings, which `git archive` would write as a checkout does.
	const asCommitted = ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf']
	const child = Bun.spawn(['git', '-C', directory, ...asCommitted, 'archive', '--format=tar.gz', ...added, commitSha], {
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'ignore',
		signal,
	})
	const [archive, exitCode] = await Promise.all([new Response(child.stdout).bytes(), child.exited])
	signal.throwIfAborted()
	if (exitCode !== 0) {
		throw new Error(`git made no archive of ${commitSha} in ${directory}: the checkout needs that commit, and git has to be 2.38 or newer`)
	}
	return archive
}
