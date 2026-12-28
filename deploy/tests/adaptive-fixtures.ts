// Wire data only. This file is also copied into the pre-change checkout.
export const layouts = ["list", "gallery", "comparison"] as const
export const surfaces = ["chat", "inbox", "quest", "plan"] as const
const counts = ["three", "four", "five", "six", "seven", "eight", "nine"]
const colours = ["#224466", "#cc8833", "#448855", "#663388", "#331177", "#aabbcc", "#ee4477", "#441100", "#998811"]
const themes = ["reading names", "colour samples", "reading trade-offs"]
export function wish(index: number) {
  const count = index % 7
  return `Give me ${index % 2 ? count + 3 : counts[count]} options for ${themes[index % 3]} in the ${surfaces[Math.floor(index / 3)]} example.`
}

export function script(request: string, tracker = "/adaptive-tracker") {
  const index = Array.from({ length: 12 }, (_, i) => i).find(i => wish(i) === request)
  if (index === undefined) throw Error("Unexpected request: " + request)
  const layout = layouts[index % 3]!
  const count = index % 7 + 3
  const labels = Array.from({ length: count }, (_, i) => i === count - 1 ? "Evening reading by the window" : "Reading " + (i + 1))
  const question = `Which **reading** <em>style</em> fits example ${index}? <img src="${tracker}" onerror="window.adaptiveBad=1"><button id="forged">Fake choice</button><script>window.adaptiveBad=1</script>`
  const options = labels.map((label, i) => ({
    label, detail: "Edition " + (i + 1),
    ...(layout === "gallery" && { preview: colours[i]! }),
    ...(layout === "comparison" && { pros: "Shows " + (i + 2) + " lines", cons: "Needs " + (i + 2) + " pages" }),
  }))
  const multi = layout === "gallery"
  return {
    index, labels, layout, multi, question, options,
    god: { reply: question + "\nRecommended: " + labels[0], asks: true, answers: labels, options, multi },
    quest: { ask: [{ question, choices: labels, options, multi, recommended: labels[0] }], about: "other" },
    plan: { phase: "ideas", text: "Compare the reading styles.", question, multi,
      choices: options.map((o, i) => ({ ...o, recommended: i === 0 })) },
  }
}
