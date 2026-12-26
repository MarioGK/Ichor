/** Plain-language list of weak points found across Ichor's current pages. */

export type WeakKind =
  | "hard to read"
  | "too much at once"
  | "uneven"
  | "too many taps"
  | "dull"

export type WeakPoint = {
  page: string
  what: string
  kind: WeakKind
}

export const WEAK: readonly {
  page: string
  what: string
  kind: "hard to read" | "too much at once" | "uneven" | "too many taps" | "dull"
}[] = [
  {
    page: "Map",
    kind: "too much at once",
    what: "Fifteen stuck quests pile overlapping boxes and unlabeled diamonds on top of each other, and the phone view clips the running count.",
  },
  {
    page: "All Gods",
    kind: "hard to read",
    what: "On a phone, long God names run behind the gold Start button, and a tall 'Since you left' block pushes the citadels out of view.",
  },
  {
    page: "Models",
    kind: "too many taps",
    what: "Reaching model rules takes 5 to 7 taps from All Gods, a disabled Ready sets block fills the top, and teaching rules sit in a plain 4-line text box.",
  },
  {
    page: "Chat",
    kind: "too much at once",
    what: "Quest cards bury the conversation, the header paints running counts in gold, and the waiting bar shows two different counts (19 and 1/18).",
  },
  {
    page: "Board",
    kind: "too much at once",
    what: "Nearly half the phone screen goes to headers and tabs while the Done tab is clipped, waiting cards glow yellow, and desktop repeats the Chat header.",
  },
  {
    page: "All pages",
    kind: "uneven",
    what: "Cut-corner plates, rounded boxes, and pill inputs clash across screens, headers do not match, and the Gods badge reads 20 on the Map but 1 in Chat.",
  },
  {
    page: "Settings",
    kind: "dull",
    what: "Flat dark cards feel plain and separate from the rest of Ichor, and desktop stacks two sidebars with duplicate search bars and God lists.",
  },
  {
    page: "Quest",
    kind: "uneven",
    what: "Desktop mixes four different border styles and cuts off the God's name, while the phone shows 0/4 proof warnings while a quest is still building.",
  },
  {
    page: "History",
    kind: "hard to read",
    what: "The time bar uses loud patterned fills and an extra green color, with 40% marked 'Not known' and mismatched time totals.",
  },
  {
    page: "Servers",
    kind: "uneven",
    what: "Sorting A to Z puts a paused server with a loud red button and a tall empty box ahead of the busy servers.",
  },
  {
    page: "Heroes",
    kind: "too much at once",
    what: "A huge portrait takes half the phone screen, hiding current work and skills while clipping names, and desktop crowds it beside Chat.",
  },
  {
    page: "Desktop rail",
    kind: "hard to read",
    what: "Timestamps and shortcut badges crowd three-line rows and cut off God names before you can tell them apart.",
  },
]
