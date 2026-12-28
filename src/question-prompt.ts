/** Shared across ordinary questions. Each role keeps its own answer envelope. */
export const ALTERNATIVES = 'An explicit request for alternatives to choose from (for example, “give me nine options”) needs the person’s choice. Offer that many distinct options, whether requested in digits or words (3 three, 4 four, 5 five, 6 six, 7 seven, 8 eight, 9 nine). Keep shorter sets when sufficient. Avoid unnecessary clarification. Use distinct standalone plain labels. Markdown or safe HTML belongs only in questions and supporting text. Use multi:true only for compatible choices. Leave room for a written answer. Never specify layout, ranking or a required selection count.'
export const SUPPORT = 'Use optional strings "preview" only for a useful color swatch (#RRGGBB) and "pros" and "cons" only for genuine trade-offs. Omit unnecessary fields, links, images and controls.'

export function choiceInstructions(field: "answers" | "choices") {
  return `${ALTERNATIVES} For ordinary decisions only, put labels in "${field}" as strings${field === "answers" ? " up to 30 characters each" : ""}. Alongside the labels you may add "multi":true and "options":[{"label":"exact matching label","detail":"short explanation"}]. ${SUPPORT} Put these optional fields on the matching option.`
}
