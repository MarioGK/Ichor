/** Orders of the page: word. */
import type { Orders } from "../orders.ts"
import * as voice from "../voice.ts"

export const orders = {
  words: voice.setWords, "word.add": voice.addWord, word: voice.setWord, "word.gone": voice.removeWord,
} satisfies Orders
