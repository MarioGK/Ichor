import type { PageHandle } from "../phone.ts"

export async function checkChatAnswer(page: PageHandle): Promise<void> {
  await page.waitFor(`document.querySelector(".chat textarea.gask-input:not([readonly])") && document.querySelector(".say textarea")`,
    "inline answer and composer available")
  await page.eval(`(() => {
    const field = document.querySelector(".chat textarea.gask-input:not([readonly])");
    const chat = field.closest(".chat"), stream = field.closest(".gchat-stream");
    const details = field.closest("details");
    const vv = visualViewport;
    const draft = Array.from({length: 24}, (_, i) => "Line " + i).join("\\n");
    const start = draft.indexOf("Line 14"), end = start + 4;
    const write = value => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const original = field.value, open = details?.open, y = scrollY;
    const style = field.style.cssText, streamStyle = stream.style.cssText;
    const height = Object.getOwnPropertyDescriptor(vv, "height");
    const offset = Object.getOwnPropertyDescriptor(vv, "offsetTop");
    window.__answerCheck = {
      field, chat, stream,
      resetDraft: () => write(original),
      visible() {
        const box = chat.getBoundingClientRect(), r = field.getBoundingClientRect();
        const top = r.top + field.clientTop + parseFloat(getComputedStyle(field).paddingTop) + 14 * 20 - field.scrollTop;
        return field === document.activeElement && field.closest("[data-answering]") &&
          field.value === draft && field.selectionStart === start && field.selectionEnd === end &&
          field.selectionDirection === "backward" && scrollY === y &&
          top >= Math.max(r.top + field.clientTop, box.top, vv.offsetTop) - 1 &&
          top + 20 <= Math.min(r.top + field.clientTop + field.clientHeight, box.bottom, vv.offsetTop + vv.height) + 1;
      },
      restore() {
        if (field.value !== original) write(original);
        field.style.cssText = style;
        stream.style.cssText = streamStyle;
        if (details) details.open = open;
        if (height) Object.defineProperty(vv, "height", height); else delete vv.height;
        if (offset) Object.defineProperty(vv, "offsetTop", offset); else delete vv.offsetTop;
        vv.dispatchEvent(new Event("resize"));
        delete window.__answerCheck;
      }
    };
    if (details) details.open = true;
    field.style.height = "94px";
    field.style.lineHeight = "20px";
    field.focus({preventScroll:true});
    write(draft);
    field.setSelectionRange(start, end, "backward");
    field.scrollTop = 0;
    Object.defineProperty(vv, "offsetTop", { configurable: true, value: 37 });
    Object.defineProperty(vv, "height", { configurable: true, value: Math.floor(innerHeight * .6) });
    vv.dispatchEvent(new Event("resize"));
    vv.dispatchEvent(new Event("scroll"));
  })()`)
  const atEnd = `(() => {
    const chat = document.querySelector(".chat");
    return !chat.querySelector("[data-answering]") && chat.scrollHeight - chat.clientHeight - chat.scrollTop <= 2;
  })()`
  try {
    await page.waitFor(`window.__answerCheck.visible()`, "selected answer line visible above keyboard with draft and focus intact")
    await page.eval(`(() => {
      const { stream, field } = window.__answerCheck;
      stream.style.paddingTop = innerHeight + "px";
      stream.style.paddingBottom = innerHeight + "px";
      field.scrollTop = field.scrollHeight;
    })()`)
    await page.waitFor(`window.__answerCheck.visible() &&
      window.__answerCheck.chat.scrollHeight - window.__answerCheck.chat.scrollTop > window.__answerCheck.chat.clientHeight + 20`,
      "answer stays visible away from the end after growth above and below")
    await page.eval(`window.__answerCheck.resetDraft(); document.querySelector(".say textarea").focus(); document.querySelector(".say textarea").click()`)
    await page.waitFor(atEnd, "chat follows the end again after leaving the answer")
  } finally {
    await page.eval(`window.__answerCheck.restore()`)
  }
  await page.waitFor(atEnd, "restored conversation at the end")
}
