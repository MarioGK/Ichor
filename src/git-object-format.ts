/** A single checkout uses one Git object format, including its tree. */
export function sameGitObjectFormat(...ids: (string | undefined)[]): boolean {
  const width = ids[0]?.length
  return (width === 40 || width === 64)
    && ids.every(id => typeof id === "string" && id.length === width && /^[a-f0-9]+$/i.test(id))
}
