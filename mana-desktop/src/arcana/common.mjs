export function check(ok, message = 'Invalid definition') {
  if (!ok) throw new Error(message)
}

export function label(value) {
  check(typeof value === 'string' && value.trim() && value.length <= 120)
  return value.trim()
}

export function web(value) {
  check(typeof value === 'string' && /^https?:\/\//i.test(value) && !/[\s\\]/.test(value))
  const url = new URL(value)
  check(!url.username && !url.password)
  return url
}

export function library(storage, profile, kind, validate) {
  check(typeof profile === 'string' && profile.length > 0)
  const key = JSON.stringify(['arcana.v1', profile, kind])
  const read = () => new Map(JSON.parse(storage.getItem(key) ?? '[]')
    .map(([name, item]) => [label(name), validate(item)]))
  const write = items => storage.setItem(key, JSON.stringify([...items]))
  return {
    list: () => [...read().keys()],
    get: name => read().get(label(name)),
    save: (name, item) => write(read().set(label(name), validate(item))),
    remove(name) {
      const items = read()
      items.delete(label(name))
      write(items)
    },
    rename(from, to) {
      const items = read()
      to = label(to)
      check(items.has(from) && !items.has(to), 'Unknown or duplicate name')
      items.set(to, items.get(from))
      items.delete(from)
      write(items)
    }
  }
}

export function reason(error) {
  return new Map([
    ['stale_reference', 'Page changed. Refresh the target.'],
    ['approval_required', 'Approval required'],
    ['handoff_required', 'Open explicitly in default browser'],
    ['policy_refused', 'Blocked by policy']
  ]).get(error?.code) ?? (error?.status === 403 ? 'Blocked by policy' : 'Page operation failed')
}

// The host must use Mana's policy and approval pipeline for every dispatched action.
export async function perform(host, action, signal) {
  signal?.throwIfAborted()
  const result = await host.dispatch(action, signal)
  if (result?.ok !== true) throw { code: result?.code, status: result?.status }
  return result
}

export function element(tag, text = '') {
  const node = document.createElement(tag)
  node.textContent = text
  return node
}

export function button(text, handler, status, live = () => true) {
  const node = element('button', text)
  node.type = 'button'
  node.onclick = async () => {
    if (!live()) return
    node.disabled = true
    try { await handler() }
    catch { if (live()) status.textContent = 'Operation failed. Check the name and definition.' }
    finally { if (live()) node.disabled = false }
  }
  return node
}
