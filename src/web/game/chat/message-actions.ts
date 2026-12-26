/** Hover tools disappear as focus enters the menu. Reuse the row's own
 * reply and copy handlers, including citation and attachment formatting. */
export const messageActions = new WeakMap<Element, { reply?: () => void; copy: () => void }>()
