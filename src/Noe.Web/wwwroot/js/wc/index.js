import { NoeComposerElement } from "./noe-composer.js";
import { NoeTerminalElement } from "./noe-terminal.js";
import { NoeDiffElement } from "./noe-diff.js";
import { NoeStreamScrollElement } from "./noe-stream-scroll.js";

const DEFINITIONS = [
  ["noe-composer", NoeComposerElement],
  ["noe-terminal", NoeTerminalElement],
  ["noe-diff", NoeDiffElement],
  ["noe-stream-scroll", NoeStreamScrollElement],
];

export function registerNoeWebComponents(registry = globalThis.customElements) {
  if (!registry) return;
  for (const [tag, ctor] of DEFINITIONS) {
    if (!registry.get(tag)) {
      registry.define(tag, ctor);
    }
  }
}

registerNoeWebComponents();

export {
  NoeComposerElement,
  NoeTerminalElement,
  NoeDiffElement,
  NoeStreamScrollElement,
};
