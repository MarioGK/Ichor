// The form for a sign-in to a forge says what the chosen forge needs, and asks for the email only where that counts.
function forgeForm(form) {
  const kind = form?.querySelector('[name=kind]')?.value
  if (!kind) return
  for (const box of form.querySelectorAll('[data-forge]')) box.hidden = !box.dataset.forge.split(' ').includes(kind)
}
addEventListener('change', e => { if (e.target.closest?.('#form-forge [name=kind]')) forgeForm(e.target.form) })
new MutationObserver(() => {
  const form = document.getElementById('form-forge')
  if (form && !form.dataset.told) { form.dataset.told = '1'; forgeForm(form) }
}).observe(document.documentElement, { childList: true, subtree: true })
