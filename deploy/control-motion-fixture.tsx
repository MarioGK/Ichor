export { controlMotion, cancelControlMotion } from "../src/web/effects/control-motion.ts"
export { feel, routeSound } from "../src/web/effects/feel.ts"
export { savePrefs } from "../src/web/effects/prefs.ts"
export { met } from "../src/web/effects/met.ts"

import { createRoot } from "react-dom/client"
import { Button } from "../src/web/game/kit.tsx"
import { feel } from "../src/web/effects/feel.ts"
import "../src/web/design/tokens.css"

createRoot(document.getElementById("kit")!).render(<>
  <Button id="double" kind="main" onClick={() => feel("press")}>Send</Button>
  <Button id="arm" kind="danger">Remove</Button>
</>)
