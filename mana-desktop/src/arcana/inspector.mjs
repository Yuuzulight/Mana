import { button, element, reason, web } from './common.mjs'

const actions = new Set(['navigate','back','forward','reload','snapshot','click','fill','select',
  'press','scroll','clickAt','typeText','mouseWheel','upload','evaluate','closePage','createPage',
  'activate','open','handoff','reconnect'])
const navigation = new Set(['navigate','back','forward','reload','closePage','reconnect'])

function origin(url) {
  try { return web(url).origin.slice(0, 256) } catch { return '' }
}

function summary(snapshot) {
  if (snapshot?.sensitive || !Array.isArray(snapshot?.elements)) return undefined
  return {
    origin: origin(snapshot.url),
    truncated: !!snapshot.truncated || snapshot.elements.length > 80,
    elements: snapshot.elements.slice(0, 80).map(e => {
      if (!e || e.sensitive || e.type === 'password') return '[hidden]'
      return [e.reference, e.role || e.tag, e.name].filter(v => typeof v === 'string')
        .map(v => v.slice(0, 100)).join(' ')
    })
  }
}

export function inspector(tabForPage = id => id) {
  function tab(id) {
    try { return tabForPage(id) } catch { return id }
  }
  const history = []
  const listeners = new Set()
  let serial = 0
  const read = () => structuredClone(history)
  function notify() {
    for (const fn of listeners) {
      try { fn(read()) } catch { /* Rendering must never change action outcomes. */ }
    }
  }
  function clear() {
    history.length = 0
    notify()
  }
  async function observe(action, invoke, dispatched = false) {
    const { op, pageId, url, ref } = action
    if (!actions.has(op)) return invoke()
    const previous = history.findLast(row => row.op === 'reconnect' || row.pageId === pageId &&
      (row.op === 'snapshot' || navigation.has(row.op)))
    const entry = {
      id: ++serial, time: new Date().toISOString(), op, pageId,
      tab: pageId ? tab(pageId) : undefined, origin: origin(url),
      target: typeof ref === 'string' ? ref.slice(0, 80) : undefined,
      snapshot: pageId && previous?.op === 'snapshot' ? previous.snapshot : undefined,
      state: 'Pending'
    }
    if (op === 'snapshot') entry.snapshot = undefined
    history.push(entry)
    if (history.length > 100) history.shift()
    notify()
    try {
      const result = await invoke()
      if (history.includes(entry)) {
        if (op === 'snapshot') entry.snapshot = summary(result)
        if ((op === 'open' || op === 'createPage') && result?.pageId) {
          entry.pageId = result.pageId
          entry.tab = tab(entry.pageId)
        }
        entry.state = dispatched && result?.ok !== true ? reason(result) :
          op === 'handoff' ? 'Sent to OS default browser by request' : 'Succeeded'
      }
      return result
    } catch (error) {
      entry.state = reason(error)
      throw error
    } finally { if (history.includes(entry)) notify() }
  }
  function wrap(client) {
    return new Proxy(client, {
      get(target, op) {
        const fn = target[op]
        if (typeof fn !== 'function') return fn
        if (!actions.has(op)) return fn.bind(target)
        return (...args) => observe({
          op, pageId: op === 'createPage' ? undefined : args[0],
          url: op === 'createPage' ? args[0] : op === 'navigate' ? args[1] : undefined,
          ref: ['click','fill','select','upload'].includes(op) ? args[1] : undefined
        }, () => fn.apply(target, args))
      }
    })
  }
  return { read, clear, observe, wrap, subscribe(fn) {
    fn(read())
    listeners.add(fn)
    return () => listeners.delete(fn)
  } }
}

export function mountInspector(root, session) {
  const list = element('ol')
  root.append(element('h3', 'Session inspector'), button('Clear history', session.clear, list), list)
  return session.subscribe(rows => {
    list.replaceChildren(...rows.map(row => {
      const item = element('li', [row.time, 'Tab', row.tab, 'Page', row.pageId, row.op,
        row.target, row.origin, row.state].filter(Boolean).join(' '))
      if (row.snapshot) {
        const details = element('details')
        details.append(element('summary', 'Snapshot'), element('pre', JSON.stringify(row.snapshot, null, 2)))
        item.append(details)
      }
      return item
    }))
  })
}
