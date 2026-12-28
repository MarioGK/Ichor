// Wire data only. This file is also copied into the pre-change checkout.
export const layouts = ["list", "gallery", "comparison"] as const
export const surfaces = ["chat", "inbox", "quest", "plan"] as const
const counts = ["three", "four", "five", "six", "seven", "eight", "nine"]
const colours = ["#224466", "#cc8833", "#448855", "#663388", "#331177", "#aabbcc", "#ee4477", "#441100", "#998811"]
const themes = ["reading names", "colour samples", "reading trade-offs"]
// Try this request in Plan first to compare structure without colours or assets.
export const inboxWish = "Give me nine Inbox layouts with a small formatted example of each. Let me choose several."
const inbox = [
  ["Focus", "<strong>Next decision</strong><br>Choose a title"],
  ["Compact", "**Two waiting** · Title · Cover"],
  ["Split", "<strong>Queue</strong> | <em>Title details</em>"],
  ["By project", "<strong>Library</strong><br>Title · Cover<br><strong>Garden</strong><br>Plant list"],
  ["Cards", "<p><strong>Book title</strong><br>Two titles to compare</p><p>Cover art</p>"],
  ["Priority", "**Urgent** · Book title<br>Later · Cover art"],
  ["Timeline", "<strong>Today</strong> · Title<br>Yesterday · Cover"],
  ["Columns", "<strong>Waiting</strong> | Done<br>Title | Cover"],
  ["Pinned", "**Keep on top** · Cover<br>Other questions · Title"],
] as const
export function wish(index: number) {
  if (index === 10) return inboxWish
  const count = index % 7
  return `Give me ${index % 2 ? count + 3 : counts[count]} options for ${themes[index % 3]} in the ${surfaces[Math.floor(index / 3)]} example.`
}

// Keep the count sweep independent from the nine-layout rendering exercises.
export function pageWish(index: number) {
  if (index === 1 || index === 7) return inboxWish + " Use the " + (index === 1 ? "chat" : "quest") + " example."
  return wish(index)
}

export function script(request: string, tracker = "/adaptive-tracker") {
  const index = Array.from({ length: 12 }, (_, i) => i).find(i => wish(i) === request || pageWish(i) === request)
  if (index === undefined) throw Error("Unexpected request: " + request)
  const layout = layouts[index % 3]!
  const count = index % 7 + 3
  const samples = request.startsWith(inboxWish)
  const labels = samples ? inbox.map(([label]) => label) : Array.from({ length: count }, (_, i) => i === count - 1 ? "Evening reading by the window" : "Reading " + (i + 1))
  const subject = samples ? "Inbox" : "reading"
  const question = `Which **${subject}** <em>style</em> fits example ${index}? <img src="${tracker}" onerror="window.adaptiveBad=1"><button id="forged">Fake choice</button><script>window.adaptiveBad=1</script>`
  const options = labels.map((label, i) => ({
    label, detail: samples ? "Layout " + (i + 1) : "Edition " + (i + 1),
    ...(samples ? { sample: inbox[i]![1] } : layout === "gallery" && { preview: colours[i]! }),
    // An incomplete set with a forbidden resource must fall back to the list.
    ...(index === 9 && i === 0 && { sample: `<img src="${tracker}">` }),
    ...(layout === "comparison" && { pros: "Shows " + (i + 2) + " lines", cons: "Needs " + (i + 2) + " pages" }),
  }))
  const multi = layout === "gallery"
  return {
    index, labels, layout, multi, question, options, subject, samples,
    god: { reply: question + "\nRecommended: " + labels[0], asks: true, answers: labels, options, multi },
    quest: { ask: [{ question, choices: labels, options, multi, recommended: labels[0] }], about: "other" },
    plan: { phase: "ideas", text: samples ? "Compare the Inbox layouts." : "Compare the reading styles.", question, multi,
      choices: options.map((o, i) => ({ ...o, recommended: i === 0 })) },
  }
}
