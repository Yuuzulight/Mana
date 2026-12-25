import { button, check, element, label, library, perform, reason, web } from './common.mjs'

export function definition(steps) {
  check(Array.isArray(steps) && steps.length && steps.length <= 50)
  return steps.map(({ op, url, role, name, input }) => {
    const page = web(url)
    check(!page.search && !page.hash)
    if (op === 'navigate') return { op, url: page.href }
    check(['click', 'fill', 'select'].includes(op))
    const step = { op, url: page.href, role: label(role), name: label(name) }
    if (op !== 'click') step.input = label(input)
    return step
  })
}

export const routines = host => library(host.storage, host.profile, 'routines', definition)

export function preview(host, pageId, steps, values, progress) {
  const plan = definition(steps)
  check(pageId && values instanceof Map)
  const inputs = new Map(values)
  for (const { input } of plan) if (input) check(typeof inputs.get(input) === 'string')
  const controller = new AbortController()
  const { signal } = controller
  let completed = 0
  let busy = false
  const report = state => progress({ state, completed, total: plan.length, pageId })
  report('Ready')
  return {
    cancel() {
      controller.abort()
      inputs.clear()
      report('Cancelled')
    },
    async run() {
      if (busy || signal.aborted || completed === plan.length) return
      busy = true
      try {
        while (!signal.aborted && completed < plan.length) {
          const step = plan[completed]
          report('Running ' + step.op)
          const action = { pageId, op: step.op, url: step.url }
          if (step.op !== 'navigate') {
            const snap = await host.client.snapshot(pageId, { signal })
            if (signal.aborted) return
            const current = web(snap.url)
            current.search = current.hash = ''
            if (current.href !== step.url || snap.truncated || snap.sensitive)
              return report('Page changed, incomplete or sensitive')
            const matches = snap.elements.filter(e =>
              e.role === step.role && e.name === step.name)
            if (matches.length !== 1) return report(matches.length ? 'Ambiguous target' : 'Missing target')
            const target = matches[0]
            if (!target.reference || target.disabled || target.sensitive || target.type === 'password')
              return report('Unavailable or sensitive target')
            action.ref = target.reference
            if (step.input) action.value = inputs.get(step.input)
          }
          await perform(host, action, signal)
          completed++
        }
        inputs.clear()
        report(signal.aborted ? 'Cancelled' : 'Complete')
      } catch (error) {
        if (!signal.aborted) report(reason(error))
      } finally { busy = false }
    }
  }
}

export function mountRoutines(root, host) {
  const store = routines(host)
  const name = element('input')
  name.placeholder = 'Routine name'
  const editor = element('textarea')
  editor.rows = 8
  editor.value = JSON.stringify([{ op: 'fill', url: 'https://example.org/', role: 'textbox',
    name: 'Search', input: 'query' }, { op: 'click', url: 'https://example.org/',
    role: 'button', name: 'Search' }], null, 2)
  const list = element('div'), form = element('div'), status = element('output')
  const control = (text, fn) => button(text, fn, status)
  let run
  function reset() {
    run?.cancel()
    run = null
    form.replaceChildren()
    status.textContent = ''
  }
  function refresh() {
    list.replaceChildren(...store.list().map(key => control(key, () => {
      reset()
      name.value = key
      editor.value = JSON.stringify(store.get(key), null, 2)
    })))
  }
  editor.oninput = name.oninput = reset
  refresh()
  root.append(element('h3', 'Routines'), list, name, editor, control('Save', () => {
    store.save(name.value, JSON.parse(editor.value))
    refresh()
  }), control('Preview', () => {
    reset()
    const steps = definition(JSON.parse(editor.value))
    const pageId = host.activePage()
    form.append(element('pre', 'Page ' + pageId + '\n' + JSON.stringify(steps, null, 2)))
    const fields = new Map()
    for (const { input } of steps) if (input && !fields.has(input)) {
      const field = element('input')
      field.autocomplete = 'off'
      const caption = element('label', input)
      caption.append(field)
      fields.set(input, field)
      form.append(caption)
    }
    form.append(control('Run / retry stopped step', async () => {
      if (!run) {
        run = preview(host, pageId, steps, new Map([...fields].map(([k, f]) => [k, f.value])),
          ({ state, completed, total }) => { status.textContent = completed + '/' + total + ' completed. ' + state })
        fields.forEach(f => { f.value = ''; f.disabled = true })
      }
      await run.run()
    }), control('Cancel', () => run?.cancel()))
  }), form, status)
  return reset
}
