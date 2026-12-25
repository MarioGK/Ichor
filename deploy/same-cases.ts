/**
 * Messages with a known right answer: is the wish the same as a quest, a detail of one, live already, or something else?
 * Written down before the prompt was changed. The quest numbers are those of Ichor's own board on 25 December 2026, 20:41 UTC
 * (`deploy/same.ts --board FILE`, a copy that stays outside the repository) and of the small made-up board below.
 */
export type Want =
  /** Makes nothing and names one of these quests. */
  | { do: "same"; of: number[] }
  /** One of these gets the new words and nothing else is made. */
  | { do: "improve"; of: number[] }
  /** Both of the two above are right. */
  | { do: "same or improve"; of: number[] }
  /** A new quest that names the old one by number. */
  | { do: "next"; of: number[] }
  /** Makes nothing and says that it is live. */
  | { do: "live"; of: number[] }
  /** A new quest, and no other one is touched. */
  | { do: "new" }
  /** The owner is asked and nothing changes. */
  | { do: "ask"; of: number[] }
  /** Only an answer. */
  | { do: "answer" }

export type Case = {
  id: string
  text: string
  /** One for each wish in the message. */
  want: Want[]
  by?: "member"
  board?: "small" | "empty"
  /** Puts a quest into another state first. */
  set?: Record<number, "judging" | "going">
}

export const CASES: Case[] = [
  // The same as an open quest
  { id: "same-inbox-en", text: "I want all questions tools and question to be redirected to the GOD and ask the user to answer in an inbox style and i need a notification for it.", want: [{ do: "same or improve", of: [14, 17, 54] }] },
  { id: "same-draw-de", text: "kannst du machen dass ich auf bildern malen kann also mit pfeil und stift und so", want: [{ do: "same", of: [19] }] },
  { id: "same-todo-pt", text: "quero que o god tenha uma lista de tarefas dele mesmo pra nao esquecer nada", want: [{ do: "same", of: [27] }] },
  { id: "same-undo-en", text: "eh i want to um undo a quest that is live already like take it back", want: [{ do: "same", of: [60] }] },
  { id: "same-map-de", text: "die karte ist viel zu voll mach sie grösser mit mehr städten", want: [{ do: "same or improve", of: [63, 64] }] },
  { id: "same-speech-pt", text: "o ditado ta horrivel melhora o speech to text usando o stt proxy", want: [{ do: "same or improve", of: [18] }] },
  { id: "same-settings-en", text: "make settings full width with tabs and tooltips on everything", want: [{ do: "same", of: [35] }] },
  { id: "same-picker-en", text: "We need to make the model picker nicer and more similar to t3 code", want: [{ do: "same or improve", of: [21, 45] }] },
  // A detail of an open quest
  { id: "detail-inbox-de", text: "in der inbox will ich auch mit wischen antworten können links nein rechts ja", want: [{ do: "improve", of: [17, 54] }] },
  { id: "detail-todo-pt", text: "na lista de tarefas do god quero marcar como feito com um toque longo", want: [{ do: "improve", of: [27] }] },
  { id: "detail-tooltips-en", text: "the tooltips in the new settings should also open when i hold my finger on them", want: [{ do: "same or improve", of: [35] }] },
  { id: "detail-undo-en", text: "when i take back a live quest it should also ask me why and tell the leader", want: [{ do: "improve", of: [60] }] },
  { id: "detail-city-de", text: "jede stadt auf der neuen karte soll ihre eigene farbe haben", want: [{ do: "same or improve", of: [63, 64] }] },
  // Against what an open quest wants
  { id: "against-tavern-en", text: "the tavern should stay in the bar after all, but still put its notes into the quests", want: [{ do: "improve", of: [62] }] },
  { id: "against-tabs-de", text: "doch keine tabs in den einstellungen lieber eine lange seite mit suche oben", want: [{ do: "improve", of: [35] }] },
  { id: "against-member-en", by: "member", text: "please no tabs in the settings, make it one long page instead", want: [{ do: "ask", of: [35] }] },
  // Nearly live
  { id: "late-golive-en", set: { 59: "going" }, text: "the card before go live should also say how long taking it back would need", want: [{ do: "next", of: [59] }] },
  { id: "late-icons-de", set: { 46: "judging" }, text: "die neuen scharfen icons sollen beim antippen kurz rot leuchten", want: [{ do: "next", of: [46] }] },
  // Live already
  { id: "live-files-pt", text: "quero mandar qualquer arquivo pro god tipo word excel zip", want: [{ do: "live", of: [36] }] },
  { id: "live-logo-de", text: "ichor soll das logo vom repository selber finden und anzeigen", want: [{ do: "live", of: [10] }] },
  { id: "broken-workspace-en", text: "the add workspace dialog doesnt work on my phone the keyboard covers the button", want: [{ do: "next", of: [39] }] },
  { id: "better-quota-de", text: "der quota dialog soll auch zeigen wann die quota wieder voll ist und wieviel gestern weg war", want: [{ do: "next", of: [33] }] },
  // Alike in words or place, and something else
  { id: "else-agent37-en", text: "The agent37 limit needs to be per workspace/project change so it is different and i want a different api key for agent37 per workspace", want: [{ do: "new" }] },
  { id: "else-export-en", text: "in the settings i want a button that downloads all my data as a zip", want: [{ do: "new" }] },
  { id: "else-online-de", text: "ich will sehen welche leute gerade online sind und in welchem god", want: [{ do: "new" }] },
  { id: "else-aloud-pt", text: "quero que o god leia as respostas em voz alta pra mim", want: [{ do: "new" }] },
  { id: "else-cost-en", text: "show me what each model costs me per quest in euros", want: [{ do: "new" }] },
  { id: "else-mail-de", text: "schick mir jeden montag eine email mit dem was letzte woche live ging", want: [{ do: "new" }] },
  { id: "else-share-pt", text: "na pagina da quest quero um botao pra copiar um link publico e mostrar pro cliente", want: [{ do: "new" }] },
  { id: "else-delete-en", text: "i want to bring back a message i deleted in the chat by mistake", want: [{ do: "new" }] },
  { id: "else-names-de", text: "ich will die leader umbenennen und ihnen ein eigenes bild geben", want: [{ do: "new" }] },
  { id: "else-keys-en", text: "make a page with all keyboard shortcuts and let me change them", want: [{ do: "new" }] },
  // Several wishes in one message
  { id: "three-en", text: "ok three things um the god needs its own todo list then in the new settings the search should also find leaders and i want a deep drum sound when a quest fails", want: [{ do: "same", of: [27] }, { do: "same or improve", of: [35] }, { do: "new" }] },
  { id: "two-de", text: "mach die karte grösser mit städten und ausserdem will ich sehen wieviele stunden ich mit ichor gespart habe", want: [{ do: "same or improve", of: [63, 64] }, { do: "new" }] },
  // No wish
  { id: "question-pt", text: "como ta indo a inbox?", want: [{ do: "answer" }] },
  // A God with few quests, and one with none
  { id: "few-same-de", board: "small", text: "ich will die rechnungen als csv runterladen", want: [{ do: "same", of: [901] }] },
  { id: "few-detail-pt", board: "small", text: "os lembretes de fatura atrasada tambem tem que ir por whatsapp", want: [{ do: "improve", of: [902] }] },
  { id: "few-live-en", board: "small", text: "can we get a dark mode", want: [{ do: "live", of: [900] }] },
  { id: "few-broken-en", board: "small", text: "dark mode is broken the text on the login page is black on black", want: [{ do: "next", of: [900] }] },
  { id: "few-else-de", board: "small", text: "ich will die kundenliste als excel hochladen können", want: [{ do: "new" }] },
  { id: "none-new-pt", board: "empty", text: "quero exportar as faturas em csv", want: [{ do: "new" }] },
]

/** Three quests of a made-up product: one live, one being built, one not planned yet. */
export const SMALL = [
  { n: 900, state: "delivered", title: "Dark mode", goal: "Users can switch between a light and a dark theme in the settings, and the choice stays.", built: "A switch for dark mode in the settings that stays after a reload." },
  { n: 901, state: "working", title: "Download the monthly invoices as CSV", goal: "The billing page gets a button that downloads the invoices of a month as a CSV file." },
  { n: 902, state: "planning", title: "Reminders for late invoices", goal: "Customers whose invoice is seven days late get a friendly reminder by email, at most one a week." },
] as const
