const ARIA_ROLE = "(?:alert|alertdialog|application|article|banner|blockquote|button|caption|cell|checkbox|code|columnheader|combobox|comment|complementary|contentinfo|definition|deletion|dialog|directory|document|emphasis|feed|figure|form|generic|grid|gridcell|group|heading|image|img|insertion|link|list|listbox|listitem|log|main|mark|marquee|math|menu|menubar|menuitem|menuitemcheckbox|menuitemradio|meter|navigation|none|note|option|paragraph|presentation|progressbar|radio|radiogroup|region|row|rowgroup|rowheader|scrollbar|search|searchbox|separator|slider|spinbutton|status|strong|subscript|suggestion|superscript|switch|tab|table|tablist|tabpanel|term|textbox|time|timer|toolbar|tooltip|tree|treegrid|treeitem)"
const ARIA_ROLES = String.raw`${ARIA_ROLE}(?:\s+${ARIA_ROLE})*`
const QUOTE = "\\\\?[\"'`]"
const ROLE = String.raw`(?<![.\w$-])role`

const ROLE_REMOVALS: readonly [RegExp, string][] = [
  [/(<[a-z][a-z0-9-]*(?=\s)(?:\{(?:[^{}]|\{[^{}]*\})*\}|"[^"]*"|'[^']*'|[^<>{}"'])*?\s)role=(?:"[^"]*"|'[^']*'|\{(?:[^{}]|\{[^{}]*\})*\}|[\w-]+)/g, "$1"],
  [new RegExp(String.raw`${ROLE}\s*[=:]\s*(${QUOTE})${ARIA_ROLES}\1`, "g"), ""],
  [new RegExp(String.raw`${ROLE}\s*=\s*\{[^{}]*?(${QUOTE})${ARIA_ROLES}\1[^{}]*\}`, "g"), ""],
  [new RegExp(String.raw`\[\s*role\s*[~|^$*]?=\s*${ARIA_ROLE}\s*\]`, "g"), "[]"],
  [/\b(?:get|query|find)(?:All)?ByRole\b/g, ""],
  [new RegExp(String.raw`\b((?:set|get|has|remove)Attribute)\s*\(\s*(${QUOTE})role\2`, "g"), "$1("],
]

export function withoutAriaRole(line: string): string {
  return ROLE_REMOVALS.reduce((text, [re, by]) => text.replace(re, by), line)
}

const ARROW = String.raw`(?<=^\s*|[\w)\]}])->`

export const CALL_DELETE_RES: readonly RegExp[] = [
  new RegExp(String.raw`${ARROW}(?:delete|forceDelete|deleteOrFail|deleteQuietly)\s*\(`),
  /\bnew\s+(?:DeleteObject|DeleteObjects|DeleteBucket|DeleteItem|Delete)Command\s*\(/,
  /\.(?:deleteObjects?|delete_objects?|deleteBlob|delete_blob)\s*\(/,
]

export const CALL_CHANGE_RES: readonly RegExp[] = [
  new RegExp(String.raw`${ARROW}(?:save|saveOrFail|saveQuietly|update|updateOrFail|updateQuietly)\s*\(`),
  /\bnew\s+(?:PutObject|CopyObject|PutItem|UpdateItem|Put|Update)Command\s*\(/,
  /\.(?:putObject|copyObject|upload_file|upload_blob)\s*\(/,
]

export const CALL_UNSURE_RES: readonly RegExp[] = [
  /\bnew\s+(?:Delete|Remove|Purge)\w*Command\s*\(/,
]

export function isRubyPath(path: string): boolean {
  return /\.(?:rb|rake|erb)$/i.test(path)
}

export const RUBY_DELETE_RES: readonly RegExp[] = [
  /\.destroy(?:!(?!=)|(?![\w!?]))/,
]

export const RUBY_CHANGE_RES: readonly RegExp[] = [
  /\.(?:update|save|create|insert|upsert|increment|decrement|toggle)!(?!=)/,
]

export const RUBY_UNSURE_RES: readonly RegExp[] = [
  /\.(?:update|save|delete)(?![\w!?])/,
]
