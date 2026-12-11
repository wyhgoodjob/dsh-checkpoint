/**
 * Branch titles for forked conversations.
 *
 * The plugin's rewind either archives its source (default) or leaves it as a
 * visible branch; either way the two conversations share a transcript prefix, so
 * they need distinguishable names. DSH's own client fork increments a trailing
 * `(n)`; this plugin's rewind uses ` - V<n>` and treats the source as V1.
 */

/**
 * The next branch title: increment a trailing `- V<n>`, otherwise start at
 * `- V2` because the source conversation counts as V1.
 * @param title - current title of the conversation being forked.
 * @returns the title for the forked conversation.
 */
export function versionedTitle(title: string): string {
  const trimmed = title.trim()
  const match = /^(.*?)\s+-\s+V(\d+)$/iu.exec(trimmed)
  if (match?.[1] !== undefined && match[2] !== undefined) {
    return `${match[1]} - V${Number(match[2]) + 1}`
  }
  return `${trimmed} - V2`
}
