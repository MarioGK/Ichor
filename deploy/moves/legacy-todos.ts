/** Keep the old owner mutation path available only to tests of pre-upgrade state. */
import type { Move } from "./move.ts"

export const move: Move = {
  from: "src/todos.ts",
  stay: ["DT", "oneLine", "whenAlreadyFired"],
  to: {
    "deploy/legacy-todos.ts": {
      what: "Reproduce historical owner records for pickup, conflict and restart tests.",
      names: ["ID", "no", "cleanOwnerTodoText", "parseOwnerWhen", "setOwnerTodo"],
    },
  },
  finish: (path, code) => path === "src/todos.ts"
    ? code.replace(/^export .* from "..\/deploy\/legacy-todos.ts"\n\n/m, "")
    : code + '\nexport * from "../src/todos.ts"\n',
}
