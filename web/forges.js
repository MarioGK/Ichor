// The form for a sign-in to a forge says what the chosen forge needs, and asks for the email only where that counts.
function forgeForm(form) {
  const kind = form?.querySelector('[name=kind]')?.value
  if (!kind) return
  for (const box of form.querySelectorAll('[data-forge]')) {
    box.hidden = !box.dataset.forge.split(' ').includes(kind)
    for (const field of box.querySelectorAll('input')) field.disabled = box.hidden
  }
  const address = form.elements.address
  address.disabled = ['azure', 'bitbucket', 'origin', 'tanstack', 'gitcafe'].includes(kind)
  address.closest('label').hidden = address.disabled
}
addEventListener('change', e => { if (e.target.closest?.('#form-forge [name=kind]')) forgeForm(e.target.form) })
addEventListener('reset', e => { if (e.target.id === 'form-forge') queueMicrotask(() => forgeForm(e.target)) })
noe.onMain(root => forgeForm(root.querySelector('#form-forge')))
