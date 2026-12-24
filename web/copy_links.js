'use strict'
// Copy message Markdown + rich selection, prompt links (/new?prompt=... and /t/<id>?prompt=...),
// transcript attachment fallback for unlinked threads, and /side command routing.
{
  const MAX_PROMPT = 8000
  const byId = id => document.getElementById(id)

  // Ensure /side and /btw from the slash menu start a side chat in the right panel.
  if (noe.slash) {
    const startSide = async form => {
      const tid = form?.dataset?.thread
      if (!tid) return
      const res = await fetch(`/t/${tid}/side`, { method: 'POST', body: new URLSearchParams() }).catch(() => null)
      if (res?.ok) await noe.apply?.(res)
    }
    noe.slash.side = startSide
    noe.slash.btw = startSide
  }

  // --- Copy message Markdown ---

  noe.copyMessage = async btn => {
    const tpl = btn?.closest?.('.msg-acts')?.querySelector('template.msg-md')
    const text = tpl ? (tpl.content ? tpl.content.textContent : tpl.textContent) : ''
    if (!text) return noe.say?.('Nothing to copy.')
    await noe.copyText?.(text)
  }

  // --- Rich text + Markdown copy on selected text inside chat messages ---

  function domToMarkdown(node) {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent || ''
    if (node.nodeType !== Node.ELEMENT_NODE) return ''
    const tag = node.tagName.toLowerCase()
    if (tag === 'template' || node.classList.contains('msg-acts') || node.classList.contains('only-heard') || node.classList.contains('code-head')) return ''
    const inner = () => [...node.childNodes].map(domToMarkdown).join('')
    if (tag === 'br') return '\n'
    if (tag === 'hr') return '\n---\n'
    if (/^h[1-6]$/.test(tag)) return `${'#'.repeat(Number(tag[1]))} ${inner().trim()}\n\n`
    if (tag === 'strong' || tag === 'b') return `**${inner()}**`
    if (tag === 'em' || tag === 'i') return `*${inner()}*`
    if (tag === 'del' || tag === 's') return `~~${inner()}~~`
    if (tag === 'code') {
      if (node.parentElement?.tagName.toLowerCase() === 'pre') return node.textContent || ''
      return '`' + (node.textContent || '') + '`'
    }
    if (tag === 'pre') {
      const code = node.querySelector('code')
      const body = (code ? code.textContent : node.textContent) || ''
      return `\n\`\`\`\n${body.replace(/\n$/, '')}\n\`\`\`\n\n`
    }
    if (tag === 'a') {
      const href = node.getAttribute('href') || ''
      return href ? `[${inner()}](${href})` : inner()
    }
    if (tag === 'blockquote') {
      return inner().trim().split('\n').map(l => `> ${l}`).join('\n') + '\n\n'
    }
    if (tag === 'li') return `- ${inner().trim()}\n`
    if (tag === 'ul' || tag === 'ol') return `${inner()}\n`
    if (tag === 'p' || tag === 'div') {
      const txt = inner().trim()
      return txt ? `${txt}\n\n` : ''
    }
    return inner()
  }

  document.addEventListener('copy', e => {
    if (e.defaultPrevented) return
    const sel = getSelection()
    if (!sel || !sel.rangeCount || sel.isCollapsed) return
    const range = sel.getRangeAt(0)
    const host = range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
      ? range.commonAncestorContainer
      : range.commonAncestorContainer.parentElement
    if (!host || host.closest('#composer, input, textarea, noe-editor')) return
    if (!host.closest('#main article.it, #main article.mine')) return
    const frag = range.cloneContents()
    // Leave messages with chips/files to composer.js if not handled, or handle cleanly here.
    const box = document.createElement('div')
    box.append(frag)
    for (const junk of box.querySelectorAll('.msg-acts, template.msg-md, .only-heard, .code-head')) junk.remove()
    const html = box.innerHTML.trim()
    const md = domToMarkdown(box).replace(/\n{3,}/g, '\n\n').trim()
    if (!md) return
    e.preventDefault()
    e.clipboardData.setData('text/html', html)
    e.clipboardData.setData('text/plain', md)
  })

  // --- Prompt links ---

  function buildPromptUrl(prompt, opts = {}) {
    if (!prompt.trim()) {
      noe.say?.('Write a prompt first.')
      return null
    }
    if (prompt.length > MAX_PROMPT) {
      noe.say?.('Prompt links support up to 8,000 characters.')
      return null
    }
    const params = new URLSearchParams()
    params.set('prompt', prompt)
    if (opts.thread) {
      return `${location.origin}/t/${opts.thread}?${params.toString()}`
    }
    if (opts.repo) params.set('repo', opts.repo)
    if (opts.provider) params.set('provider', opts.provider)
    if (opts.model) params.set('model', opts.model)
    if (opts.pr) params.set('pr', opts.pr)
    return `${location.origin}/new?${params.toString()}`
  }

  function currentModelParts(form) {
    const raw = form?.elements?.model?.value || ''
    if (!raw) return { provider: '', model: '' }
    const slash = raw.indexOf('/')
    if (slash < 0) return { provider: '', model: raw }
    let prov = raw.slice(0, slash)
    const at = prov.indexOf('@')
    if (at >= 0) prov = prov.slice(0, at)
    return { provider: prov, model: raw.slice(slash + 1) }
  }

  noe.copyPromptLink = async mode => {
    const form = byId('composer')
    const area = form?.elements?.text
    const text = (area?.value || '').trim()
    const wrap = form?.querySelector('.prompt-link-wrap')
    const thread = form?.dataset?.thread || ''
    let url = null
    if (mode === 'thread' && thread) {
      url = buildPromptUrl(text, { thread })
    } else if (mode === 'full') {
      const { provider, model } = currentModelParts(form)
      let repo = wrap?.dataset?.repo || ''
      const projSelect = form?.elements?.project
      if (!repo && projSelect?.selectedOptions?.[0]?.dataset?.repo) repo = projSelect.selectedOptions[0].dataset.repo
      const pr = wrap?.dataset?.pr || ''
      url = buildPromptUrl(text, { repo, provider, model, pr })
    } else {
      url = buildPromptUrl(text)
    }
    if (url) await noe.copyText?.(url)
  }

  noe.copyPromptLinkFrom = async btn => {
    const tpl = btn?.closest?.('.msg-acts')?.querySelector('template.msg-md')
    const text = (tpl ? (tpl.content ? tpl.content.textContent : tpl.textContent) : '').trim()
    const form = byId('composer')
    const wrap = form?.querySelector('.prompt-link-wrap')
    const { provider, model } = currentModelParts(form)
    const url = buildPromptUrl(text, {
      repo: wrap?.dataset?.repo || '',
      provider,
      model,
      pr: wrap?.dataset?.pr || '',
    })
    if (url) await noe.copyText?.(url)
  }

  // --- Transcript attachment fallback when a thread cannot be read directly ---

  noe.attachTranscript = async (threadId, label) => {
    const form = byId('composer')
    if (!form?.attachText) return false
    const res = await fetch(`/t/${encodeURIComponent(threadId)}/transcript`).catch(() => null)
    if (!res?.ok) return false
    const text = await res.text()
    const stem = (label || threadId).replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || threadId
    form.attachText(`transcript-${stem}`, text)
    return true
  }

  // Pasting an unlinked/other-host thread URL attaches a transcript file rather than a broken chip.
  document.addEventListener('paste', async e => {
    const area = e.target?.closest?.('#composer [name=text]')
    if (!area || e.defaultPrevented) return
    const form = area.form || byId('composer')
    if (!form?.attachText) return
    const raw = (e.clipboardData?.getData('text') || '').trim()
    const m = raw.match(/^(https?:\/\/[^/\s]+)\/t\/(th_[\w-]+)(?:[?#]\S*)?$/)
    if (!m || m[1] === location.origin) return
    e.preventDefault()
    const text = `# External thread transcript\nSource: ${raw}\nThread: ${m[2]}\nNote: This thread belongs to an unlinked server and was attached as a transcript reference.\n`
    form.attachText(`thread-${m[2]}`, text)
    noe.say?.('Attached unlinked thread as a transcript file.')
  })

  // --- Incoming prompt link on an existing thread (/t/<id>?prompt=...) ---

  function applyIncomingPrompt(root) {
    const carrier = root?.querySelector?.('#prompt-link-incoming')
    if (!carrier) return
    const incoming = carrier.dataset.prompt || ''
    const stripped = Number(carrier.dataset.stripped || '0')
    const truncated = carrier.dataset.truncated === '1'
    carrier.remove()
    if (stripped > 0) {
      noe.note?.({
        id: 'prompt-link-warn',
        tone: 'warn',
        text: `Removed ${stripped} invisible ${stripped === 1 ? 'character' : 'characters'} from this prompt link.`,
      })
    }
    if (truncated) {
      noe.note?.({
        id: 'prompt-link-trim',
        tone: 'warn',
        text: 'This prompt link was longer than 8,000 characters and was shortened.',
      })
    }
    const form = root.querySelector('#composer')
    const area = form?.elements?.text
    if (!area || !incoming) return
    const cleanUrl = () => {
      const u = new URL(location.href)
      u.searchParams.delete('prompt')
      history.replaceState(null, '', u.pathname + u.search + u.hash)
    }
    const setDraft = value => {
      if (area.replace) area.replace(0, area.value.length, value, 'set')
      else area.value = value
      area.dispatchEvent(new Event('input', { bubbles: true }))
      area.focus()
    }
    if (!area.value.trim() || area.value === incoming) {
      setDraft(incoming)
      cleanUrl()
      return
    }
    noe.note?.({
      id: 'prompt-link-draft',
      text: 'This link has a prompt, and you already have a draft here.',
      dismiss: false,
      actions: [
        {
          control: 'prompt-link.replace',
          text: 'Replace draft',
          run: () => {
            setDraft(incoming)
            noe.unnote?.('prompt-link-draft')
            cleanUrl()
          },
        },
        {
          control: 'prompt-link.keep',
          text: 'Keep my draft',
          run: () => {
            noe.unnote?.('prompt-link-draft')
            cleanUrl()
          },
        },
      ],
    })
  }

  applyIncomingPrompt(byId('main'))
  noe.features?.main?.push(root => applyIncomingPrompt(root))
}
