(() => {
  ichor.eye = el => {
    const field = el.closest('.password').querySelector('input'), open = field.type === 'password'
    field.type = open ? 'text' : 'password'
    el.title = el.ariaLabel = open ? 'Hide what is typed' : 'Show what is typed'
    el.setAttribute('aria-pressed', open)
    field.focus()
  }
})()
