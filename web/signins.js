// A new conversation may change project before it has a thread id.
(() => {
  function accounts(form) {
    const model = form?.elements.model
    if (!model || !form.elements.project) return
    for (const group of model.querySelectorAll('optgroup[data-exceptions]')) {
      const exception = group.dataset.exceptions.split(' ').includes(form.elements.project.value)
      group.hidden = group.disabled = (group.dataset.enabled === '1') === exception
      if (group.hidden && group.contains(model.selectedOptions[0])) {
        model.value = ''
        model.dispatchEvent(new Event('change', {bubbles: true}))
      }
    }
  }
  document.addEventListener('change', e => {
    if (e.target.name === 'project' && e.target.form?.id === 'composer') accounts(e.target.form)
  })
  ichor.features.main.push(root => accounts(root.querySelector('#composer')))
  accounts(document.querySelector('#composer'))

  ichor.accountProgram = async (button, action) => {
    const row = button.closest('[data-program]')
    if (action === 'update' && !confirm(`Update the saved program on ${row.querySelector('.grow').textContent}? Other accounts may also use it.`)) return
    const result = row.querySelector('output')
    const buttons = row.querySelectorAll('button')
    buttons.forEach(b => b.disabled = true)
    result.textContent = action === 'update' ? 'Updating…' : 'Checking…'
    const limit = action === 'update' ? 960000 : 30000
    const until = Date.now() + limit
    try {
      while (row.isConnected && Date.now() < until) {
        const response = await fetch(`${row.dataset.program}/${action}`, {method: 'POST'})
        if (!response.ok) throw Error()
        const text = await response.json()
        if (text) { result.textContent = text; return }
        action = 'result'
        await new Promise(resolve => setTimeout(resolve, limit > 30000 ? 2000 : 500))
      }
      result.textContent = 'The server has not answered. Check again.'
    } catch { result.textContent = 'Could not check this program.' }
    finally { buttons.forEach(b => b.disabled = false) }
  }

  // Signing stays in this browser. Only the public key and signed document can leave it.
  const base64 = bytes => btoa(Array.from(new Uint8Array(bytes), n => String.fromCharCode(n)).join(''))
  const compact = bytes => base64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  const json = value => compact(new TextEncoder().encode(JSON.stringify(value)))
  const pem = (kind, bytes) => `-----BEGIN ${kind} KEY-----\n${base64(bytes).match(/.{1,64}/g).join('\n')}\n-----END ${kind} KEY-----\n`
  const download = (name, text) => {
    const a = document.createElement('a')
    a.download = name
    a.href = URL.createObjectURL(new Blob([text], {type: 'application/octet-stream'}))
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 30000)
  }
  const xml = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  function plist(value) {
    if (Array.isArray(value)) return `<array>${value.map(plist).join('')}</array>`
    if (typeof value === 'boolean') return value ? '<true/>' : '<false/>'
    if (typeof value === 'number') return `<integer>${value}</integer>`
    if (typeof value === 'string') return `<string>${xml(value)}</string>`
    return `<dict>${Object.entries(value).map(([k,v]) => `<key>${xml(k)}</key>${plist(v)}`).join('')}</dict>`
  }
  function policyText() {
    const policy = JSON.parse(document.querySelector('[data-c="policy.document"]').value)
    if (policy.schemaVersion !== 1 || !policy.organization || policy.remote || 'aud' in policy) throw Error()
    return policy
  }
  ichor.policyExport = (kind) => {
    try {
      const policy = policyText()
      if (kind === 'json') download('policy.json', JSON.stringify(policy, null, 2))
      if (kind === 'mac') {
        const id = crypto.randomUUID()
        const profile = {PayloadType: 'Configuration', PayloadVersion: 1, PayloadIdentifier: 'app.ichor.policy', PayloadUUID: id, PayloadDisplayName: 'Ichor', PayloadScope: 'System', PayloadContent: [{PayloadType: 'app.ichor', PayloadIdentifier: 'app.ichor.policy.settings', PayloadVersion: 1, PayloadUUID: crypto.randomUUID(), PayloadDisplayName: 'Ichor policy', Policy: JSON.stringify(policy)}]}
        download('ichor.mobileconfig', `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0">${plist(profile)}</plist>`)
      }
      if (kind === 'win') {
        download('ichor.admx', `<?xml version="1.0" encoding="utf-8"?><policyDefinitions revision="1.0" schemaVersion="1.0"><policyNamespaces><target prefix="ichor" namespace="Ichor.Policy"/></policyNamespaces><resources minRequiredRevision="1.0"/><supportedOn><definitions><definition name="Server" displayName="$(string.Server)"/></definitions></supportedOn><policies><policy name="Ichor" class="Machine" displayName="$(string.Server)" key="Software\\Policies\\Ichor" valueName="Policy"><supportedOn ref="Server"/><enabledValue><string>${xml(JSON.stringify(policy))}</string></enabledValue><disabledValue><delete/></disabledValue></policy></policies></policyDefinitions>`)
        download('ichor.adml', '<?xml version="1.0" encoding="utf-8"?><policyDefinitionResources revision="1.0" schemaVersion="1.0"><displayName>Ichor</displayName><description>Organization policy</description><resources><stringTable><string id="Server">Ichor server policy</string></stringTable><presentationTable/></resources></policyDefinitionResources>')
      }
    } catch { ichorToast('Check the policy document before exporting.') }
  }
  ichor.policySign = async el => {
    const panel = el.closest('details')
    const result = panel.querySelector('output')
    result.textContent = ''
    try {
      const policy = policyText()
      const url = panel.querySelector('[type=url]').value.trim()
      const address = new URL(url)
      if (address.protocol !== 'https:' || address.username || address.password || address.hash) throw Error()
      const input = panel.querySelector('[type=file]')
      const file = input.files[0]
      let key, pub
      if (file) {
        const data = (await file.text()).replace(/-----(BEGIN|END) PRIVATE KEY-----|\s/g, '')
        key = await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(data), c => c.charCodeAt(0)), 'Ed25519', true, ['sign'])
        const {kty, crv, x} = await crypto.subtle.exportKey('jwk', key)
        pub = await crypto.subtle.importKey('jwk', {kty, crv, x}, 'Ed25519', true, ['verify'])
      } else {
        const pair = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify'])
        key = pair.privateKey
        pub = pair.publicKey
      }
      const body = json({typ:'t3-managed-policy+jwt', alg:'EdDSA'}) + '.' + json({...policy, aud:url})
      const signature = await crypto.subtle.sign('Ed25519', key, new TextEncoder().encode(body))
      const publicKey = pem('PUBLIC', await crypto.subtle.exportKey('spki', pub))
      const pointer = {schemaVersion:1, organization:policy.organization, remote:{url, publicKeys:[publicKey]}}
      for (const [name, text] of [['policy.jwt', body + '.' + compact(signature)], ['pointer.json', JSON.stringify(pointer, null, 2)]]) {
        const label = document.createElement('label')
        label.textContent = name
        const box = document.createElement('textarea')
        box.readOnly = true
        box.rows = 5
        box.value = text
        label.append(box)
        result.append(label)
      }
    } catch { result.textContent = 'Check the HTTPS address, policy and Ed25519 key. Signing needs a secure browser connection.' }
  }
})()
