import { activeAnswer, subscribeAnswer } from "./answer-session.ts"

export function watchRepairAnswer(socket: WebSocket) {
  let timer: ReturnType<typeof setInterval> | undefined
  function send() {
    if (socket.readyState !== 1) return
    try { socket.send(JSON.stringify({ type: "repair-answer", key: activeAnswer()?.key ?? null })) }
    catch { socket.close() }
  }
  function changed() {
    clearInterval(timer)
    if (activeAnswer()) {
      timer = setInterval(send, 15_000)
      if (typeof timer === "object") timer.unref?.()
    }
    send()
  }
  const unsubscribe = subscribeAnswer(changed)
  if (activeAnswer()) changed()
  return () => {
    unsubscribe()
    clearInterval(timer)
  }
}
