import { createRoot } from "react-dom/client"
import { FreshHeadActions } from "../../src/web/fresh.tsx"
import { Board } from "../../src/web/game/board.tsx"
import { GodHead } from "../../src/web/game/chat.tsx"
import { Menu, PhoneBar } from "../../src/web/game/menu.tsx"
import { useLive } from "../../src/web/live.ts"
import { useRoute } from "../../src/web/ui.tsx"

function Pair() {
  const live = useLive()
  const route = useRoute()
  const forge = live.project.find(p => p.id === "forge")
  const lantern = live.project.find(p => p.id === "lantern")
  if (!forge || !lantern) return null
  const guest = live.me?.role === "guest"
  return <div className="app" data-page="chat" data-view="chat">
    <Menu route={route} current={lantern.id} />
    <main className="chatpane gchat">
      <GodHead project={lantern} gods={[forge, lantern]} guest={guest}
        quests={live.quest} tasks={live.task} thinking={[]}
        onBack={() => {}} onBoard={() => {}} onMap={() => {}}
        actions={<FreshHeadActions project={lantern} guest={guest} archived={false} openNotes={[]} />}
      />
    </main>
    <aside aria-label="Quest board"><Board project={lantern} view="board" quest="" /></aside>
    <PhoneBar route={route} view="chat" project={lantern} />
  </div>
}

createRoot(document.getElementById("app")!).render(<Pair />)
