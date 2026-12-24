// The host owns every target. The only data sent to the opaque frame is its own call and its own server's replies.
(() => {
  const button = (name, label, click) => {
    const b = document.createElement('button')
    b.className = 'btn ghost'
    b.type = 'button'
    b.dataset.c = `mcp.${name}`
    b.textContent = label
    b.onclick = click
    return b
  }
  const require = (ok, why = 'Invalid app request.') => { if (!ok) throw Error(why) }
  const textOf = content => (Array.isArray(content) ? content : [content]).map(block => {
    require(block?.type === 'text' && typeof block.text === 'string')
    return block.text
  }).join('\n')
  const maxBytes = 25 * 1024 * 1024
  const bytes = item => {
    if (typeof item?.text === 'string') {
      require(item.text.length <= maxBytes, 'Files exceed 25 MB.')
      return new TextEncoder().encode(item.text)
    }
    require(typeof item?.blob === 'string')
    require(item.blob.length <= Math.ceil(maxBytes / 3) * 4, 'Files exceed 25 MB.')
    return Uint8Array.from(atob(item.blob), c => c.charCodeAt(0))
  }

  class App extends HTMLElement {
    connectedCallback() {
      if (!this.isConnected) return
      this.stop?.()
      const box = document.createElement('div'), head = document.createElement('div'), title = document.createElement('span')
      box.className = 'frame'
      box.popover = 'auto'
      head.className = 'frame-head'
      title.className = 'grow'
      title.textContent = this.dataset.server
      const large = button('large', 'Full screen', () => box.togglePopover())
      const close = button('close', 'Close app', () => this.stop())
      head.append(title, large, close)
      box.append(head)
      this.replaceChildren(box)

      const id = this.id.slice(4), base = `/t/${this.dataset.thread}/app/${id}/`
      const abort = new AbortController(), {signal} = abort
      const frame = document.createElement('iframe')
      frame.title = `${this.dataset.server} app`
      frame.sandbox = 'allow-scripts'
      frame.referrerPolicy = 'no-referrer'
      frame.allow = "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; fullscreen 'none'"
      const proof = '#' + crypto.getRandomValues(new Uint32Array(4)).join('-')
      frame.src = `/page/${id}${proof}`
      let port, loaded = false, ready = false, question, pending = 0, serial = 0, hasContext = false
      const checks = new Map()
      const full = () => box.matches(':popover-open')
      const current = () => require(!signal.aborted && this.isConnected && frame.isConnected, 'App closed.')
      const post = async (path, values) => {
        current()
        const r = await fetch(base + path, {method: 'POST', body: new URLSearchParams({...values, document: proof}), signal})
        require(r.ok, 'Request refused.')
        const result = await r.json()
        current()
        require(!result.problem, result.problem)
        return result
      }
      const request = async values => {
        const {call} = await post('start', values)
        for (;;) {
          await new Promise(done => setTimeout(done, 150))
          const answer = await post('result', {call})
          if (!answer.wait) return answer.result
        }
      }
      // Keep the entire action visible in trusted chrome. Navigation cancels an outstanding decision.
      const ask = async (action, detail) => {
        current()
        require(!question && !document.querySelector('dialog[open]'), 'Another question is open.')
        if (full()) box.hidePopover()
        const dialog = question = document.createElement('dialog')
        dialog.className = 'mcp-question'
        const heading = document.createElement('h3'), body = document.createElement('pre')
        heading.textContent = `${this.dataset.server}: ${action}`
        body.textContent = detail
        const no = button('decline', 'Decline', () => dialog.close('no'))
        const yes = button('allow', 'Allow', () => dialog.close('yes'))
        yes.className = 'btn main'
        dialog.append(heading, body, no, yes)
        this.append(dialog)
        await new Promise(done => { dialog.onclose = done; dialog.showModal() })
        question = null
        dialog.remove()
        current()
        require(dialog.returnValue === 'yes', 'Declined.')
      }
      const download = async list => {
        require(Array.isArray(list) && list.length && list.length <= 10)
        const files = []
        let total = 0
        for (const entry of list) {
          const linked = entry.type === 'resource_link'
          require(linked || entry.type === 'resource')
          const r = linked ? entry : entry.resource
          require(typeof r?.uri === 'string')
          const name = String(r.name || r.uri.split('/').pop() || 'download').replace(/[\\/:*?"<>|\p{C}]/gu, '_').slice(0, 180)
          require(name && name !== '.' && name !== '..')
          const data = bytes(linked ? (await request({method: 'resources/read', uri: r.uri})).contents[0] : r)
          total += data.byteLength
          require(total <= maxBytes, 'Files exceed 25 MB.')
          files.push({name, data})
        }
        await ask('Save these files?', files.map(f => `${f.name} (${f.data.byteLength} bytes)`).join('\n'))
        for (const f of files) {
          current()
          const a = document.createElement('a')
          a.href = URL.createObjectURL(new Blob([f.data], {type: 'application/octet-stream'}))
          a.download = f.name
          a.click()
          setTimeout(() => URL.revokeObjectURL(a.href), 60000)
        }
        return {}
      }
      const send = data => { if (!signal.aborted) port?.postMessage({jsonrpc: '2.0', ...data}) }
      const context = () => ({platform: 'web', theme: getComputedStyle(frame).colorScheme === 'light' ? 'light' : 'dark',
        displayMode: full() ? 'fullscreen' : 'inline', availableDisplayModes: ['inline', 'fullscreen'],
        containerDimensions: {width: frame.clientWidth, maxHeight: full() ? frame.clientHeight : 1200}})
      box.ontoggle = () => {
        large.textContent = full() ? 'Exit full screen' : 'Full screen'
        if (ready) send({method: 'ui/notifications/host-context-changed', params: context()})
      }
      this.stop = (reason = '', unloading = false) => {
        if (signal.aborted) return
        abort.abort()
        checks.clear()
        if (hasContext) fetch(base + 'close', {method: 'POST', body: new URLSearchParams({document: proof}), keepalive: unloading}).then(r => r.text()).catch(() => {})
        port?.close()
        question?.close('no')
        if (full()) box.hidePopover()
        frame.remove()
        if (reason) title.textContent = reason
        head.replaceChildren(title, button('show', 'Show app', () => this.connectedCallback()))
      }
      frame.onload = () => {
        if (loaded) this.stop('The app left its page and stopped.')
        loaded = true
      }
      const handle = async (method, p) => {
        current()
        if (method === 'ui/initialize') return {protocolVersion: '2026-01-26', hostInfo: {name: 'Ichor', version: '1'},
          hostCapabilities: {serverTools: {}, serverResources: {}, openLinks: {}, message: {text: {}}, downloadFile: {},
            updateModelContext: {text: {}, structuredContent: {}}, sandbox: {}}, hostContext: context()}
        if (method === 'ui/notifications/initialized') {
          ready = true
          send({method: 'ui/notifications/tool-input', params: {arguments: JSON.parse(this.dataset.input || '{}')}})
          send({method: 'ui/notifications/tool-result', params: JSON.parse(this.dataset.result)})
          return
        }
        require(ready)
        switch (method) {
          case 'ping': return {}
          case 'ui/notifications/size-changed':
            if (!full() && Number.isFinite(p.height)) frame.style.height = Math.min(1200, Math.max(64, p.height)) + 'px'
            return
          case 'ui/notifications/request-teardown': return full() ? box.hidePopover() : this.stop()
          case 'ui/request-display-mode':
            if (p.mode === 'inline' && full()) box.hidePopover()
            if (p.mode === 'fullscreen' && !full() && !question && document.activeElement === frame && navigator.userActivation?.isActive) box.showPopover()
            return {mode: context().displayMode}
          case 'tools/call': {
            const name = p.name, args = JSON.stringify(p.arguments ?? {})
            require(typeof name === 'string' && args.length < 500000)
            const {readOnly} = await post('info', {name})
            if (!readOnly) await ask(`Run ${name}?`, args)
            return request({method, name, args, approved: readOnly ? 'no' : 'yes'})
          }
          case 'resources/read':
            require(typeof p.uri === 'string' && p.uri.length <= 4096)
            return request({method, uri: p.uri})
          case 'ui/update-model-context': {
            const text = [textOf(p.content ?? []), JSON.stringify(p.structuredContent)].filter(Boolean).join('\n')
            require(text.length <= 16000)
            hasContext = true
            return post('context', {text})
          }
          case 'ui/message': {
            const text = textOf(p.content).trim()
            require(text.length && text.length <= 16000)
            await ask('Send this message to the thread?', text)
            return post('message', {text, approved: 'yes'})
          }
          case 'ui/open-link': {
            const url = new URL(p.url)
            require(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password)
            await ask('Open this link?', url.href)
            window.open(url.href, '_blank', 'noopener,noreferrer')
            return {}
          }
          case 'ui/download-file': return download(p.contents)
          default: throw Error('Unsupported app request.')
        }
      }
      // WindowProxy survives navigation. Only dispatch a request after the original document answers on its port.
      addEventListener('message', e => {
        if (e.source !== frame.contentWindow || e.origin !== 'null' || !e.data) return
        if (!port && e.data.mcpDocument === proof && e.ports.length === 1) {
          port = e.ports[0]
          port.onmessage = ({data}) => {
            if (data === 'left') return this.stop('The app left its page and stopped.')
            const run = checks.get(data)
            if (run) { checks.delete(data); run() }
          }
          return
        }
        const {jsonrpc, id, method, params} = e.data
        if (!port || jsonrpc !== '2.0' || typeof method !== 'string' || pending + checks.size >= 12) return
        const notice = method.startsWith('ui/notifications/')
        if (!notice && typeof id !== 'string' && typeof id !== 'number') return
        const check = ++serial
        checks.set(check, async () => {
          pending++
          try {
            const result = await handle(method, params ?? {})
            if (!notice) send({id, result})
          } catch (error) {
            if (!notice) send({id, error: {code: -32000, message: error.message}})
          } finally { pending-- }
        })
        port.postMessage(check)
      }, {signal})
      addEventListener('pagehide', () => this.stop('', true), {signal})
      box.append(frame)
    }
    disconnectedCallback() { this.stop?.() }
  }
  customElements.define('ichor-mcp', App)
  ichor.registry = el => {
    const dialog = document.getElementById('install-skill'), form = dialog.querySelector('form')
    form.reset()
    form.elements.url.value = `https://github.com/${el.dataset.repo}`
    dialog.showPopover()
  }
  ichor.mcpImport = el => {
    const data = JSON.parse(el.dataset.found)
    const dialog = document.getElementById('add-connection'), form = dialog.querySelector('form')
    form.reset()
    for (const key of ['name', 'command', 'url']) form.elements.namedItem(key).value = data[key]
    form.elements.kind.value = data.command ? 'command' : 'address'
    if (form.elements.project) form.elements.project.value = el.dataset.project || ''
    form.elements.namedItem(data.command ? 'env' : 'headers').value = data.values
    dialog.showPopover()
    ichor.say('Enter literal values and command arguments again. Provider sign-ins stay with the provider.')
  }

  ichor.mcpSignIn = async (server, name) => {
    const box = document.createElement('dialog'), title = document.createElement('h3')
    box.className = 'mcp-question'
    title.textContent = `Sign in to ${name}`
    const status = document.createElement('p'), actions = document.createElement('div')
    status.textContent = 'Finding the sign-in page…'
    box.append(title, status, actions, button('login-close', 'Close', () => box.close()))
    box.onclose = () => box.remove()
    document.getElementById('main').append(box)
    box.showModal()
    const submit = async (step, values = {}) => {
      const r = await fetch(`${server}/login/${step}`, {method: 'POST', body: new URLSearchParams(values)})
      if (!r.ok || !r.headers.get('content-type')?.includes('application/json')) throw Error('You need permission to manage accounts.')
      const data = await r.json()
      require(!data.problem, data.problem)
      return data
    }
    const follow = async (step, values) => {
      try {
        await submit(step, values)
        while (box.isConnected && box.open) {
          const data = await submit('status')
          if (data.signed) { box.close(); return }
          if (data.link && !actions.childElementCount) {
            status.textContent = 'Open the sign-in page. If it cannot return here, paste the final address.'
            const link = document.createElement('a')
            link.href = data.link
            link.rel = 'noopener noreferrer'
            link.target = '_blank'
            link.className = 'link'
            link.dataset.c = 'mcp.login-open'
            link.textContent = `Continue at ${new URL(data.link).host}`
            const field = document.createElement('input')
            field.type = 'password'
            field.autocomplete = 'off'
            field.placeholder = 'Final address'
            field.setAttribute('aria-label', 'Final address')
            field.dataset.c = 'mcp.address'
            actions.className = 'stack'
            actions.append(link, field, button('finish', 'Finish sign-in', async () => {
              try { await submit('finish', {address: field.value}); field.value = '' }
              catch (e) { status.textContent = e.message }
            }))
          }
          await new Promise(done => setTimeout(done, data.link ? 1500 : 300))
        }
      } catch (e) { status.textContent = e.message }
    }
    await follow('begin')
  }
})()
