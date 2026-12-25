/** Ichor is always dark: nothing in the page may follow the light setting of a phone. */
import { Glob } from "bun"

const LIGHT = /prefers-color-scheme:\s*light|data-theme=["']?light|color-scheme:\s*light|content="dark light"/
const found: string[] = []
for (const f of new Glob("src/**/*.{css,ts,tsx,js,html}").scanSync(".")) {
  const lines = (await Bun.file(f).text()).split("\n")
  lines.forEach((l, i) => { if (LIGHT.test(l)) found.push(`${f}:${i + 1}`) })
}
if (found.length) throw new Error(`Ichor has no light mode any more. Delete these light styles, keep only the dark ones: ${found.join(", ")}`)
console.log("Dark only: no light styles found.")
