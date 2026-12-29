import type { Move } from "./move.ts"

export const move: Move = {
  from: "src/web/todo.tsx",
  stay: ["KEEP_DONE_MS", "SUMMARY_ORDER", "LINE_LABEL", "todoLineLabel", "summarizeTodoLines",
    "wakeTodoTitle", "AddScheduleMode", "EditScheduleMode", "defaultNextHourValue",
    "TodoListViewProps", "TodoListView", "TodoTab"],
  to: {
    "src/web/todo-display.ts": {
      what: "Shared to-do limits and local schedule labels for the board and Atlas.",
      names: ["MAX_OPEN_TODOS", "MAX_TODO_TEXT", "pad2", "sameLocalDay", "formatTodoTimeUi",
        "formatTodoWhenUi", "formatTodoDueWhyUi", "toDateTimeLocalValue", "parseDateTimeLocalValue"],
    },
  },
  finish: (_, code) => code.replace('from "./todo.css"', 'from "./todo.css" with { type: "text" }'),
}
