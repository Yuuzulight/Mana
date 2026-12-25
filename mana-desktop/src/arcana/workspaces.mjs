import { button, check, element, library, perform, reason, web } from './common.mjs'

export const MAX_TABS = 50

function checkSize(tabs) {
  check(Array.isArray(tabs) && tabs.length > 0 && tabs.length <= MAX_TABS)
}

function validate({ tabs, active }) {
  checkSize(tabs)
  check(Number.isInteger(active) && active >= 0 && active < tabs.length)
  return { active, tabs: tabs.map(({ url, title }) => {
    const page = web(url)
    check(!page.search && !page.hash)
    return { url: page.href, title: String(title ?? '').slice(0, 200) }
  }) }
}

export const workspaces = host => library(host.storage, host.profile, 'workspaces', validate)

export function capture(tabs, pageId) {
  checkSize(tabs)
  const active = tabs.findIndex(t => t.targetId === pageId)
  return validate({ tabs, active })
}

export function restore(host, item, update, signal) {
  const profile = host.profile
  const live = () => !signal?.aborted && host.profile === profile
  const { tabs, active } = validate(item)
  const rows = tabs.map(tab => ({ ...tab, state: 'Pending' }))
  // Publish a live view with one immutable replacement per changed row.
  const view = rows.map(row => Object.freeze({ ...row }))
  function notify(index) {
    view[index] = Object.freeze({ ...rows[index] })
    update(view, index)
  }
  let busy = false
  async function open(index, before) {
    const row = rows[index]
    row.state = 'Opening'
    notify(index)
    if (!live()) return
    try {
      const result = await perform(host, { op: 'open', url: row.url, before }, signal)
      if (!live()) return
      check(typeof result.pageId === 'string' && result.pageId)
      row.pageId = result.pageId
      row.state = 'Opened'
    } catch (error) {
      if (!live()) return
      row.state = reason(error)
    }
    notify(index)
  }
  return async function retry(only) {
    if (busy || !live()) return
    busy = true
    try {
      // Compute insertion anchors once, including for a retry of several gaps.
      const anchors = []
      let next
      for (let i = rows.length - 1; i >= 0; i--) {
        anchors[i] = next
        if (rows[i].pageId) next = rows[i].pageId
      }
      for (const [i, row] of rows.entries()) {
        if (row.pageId || (only !== undefined && i !== only)) continue
        await open(i, anchors[i])
        if (!live()) return
      }
      const selected = rows[active]
      // Mana remounts on activation. Keep retry and handoff controls until every tab opens.
      if (rows.every(row => row.pageId)) {
        try {
          await perform(host, { op: 'activate', pageId: selected.pageId }, signal)
          if (!live()) return
          selected.state = 'Selected'
        } catch (error) {
          if (!live()) return
          selected.state = reason(error)
        }
        notify(active)
      }
    } finally { busy = false }
  }
}

export function mountWorkspaces(root, host) {
  const lifetime = new AbortController()
  const { signal } = lifetime
  const profile = host.profile
  const live = () => !signal.aborted && host.profile === profile
  const store = workspaces(host)
  const name = element('input'), list = element('div'), results = element('ol'), status = element('output')
  name.placeholder = 'Workspace name'
  const control = (text, fn) => button(text, fn, status, live)
  let restoring = false
  async function attempt(retry, index) {
    if (restoring) return
    restoring = true
    try { await retry(index) }
    finally { restoring = false }
  }
  function refresh() {
    list.replaceChildren()
    for (const key of store.list()) {
      const row = element('div', key)
      row.append(control('Rename to entered name', () => { store.rename(key, name.value); refresh() }),
        control('Delete', () => { store.remove(key); refresh() }),
        control('Restore', () => {
          if (restoring) return
          const item = store.get(key)
          const nodes = item.tabs.map(({ title, url }) => element('li', (title || url) + ' ? Pending'))
          results.replaceChildren(...nodes)
          const retry = restore(host, item, (rows, i) => {
            const { title, url, state } = rows[i]
            const li = nodes[i]
            li.textContent = (title || url) + ' ? ' + state
            if (!['Opened','Selected','Pending','Opening'].includes(state))
              li.append(control('Retry', () => attempt(retry, i)))
            if (state === reason({ code: 'handoff_required' }))
              li.append(control('Open in default browser', () => perform(host, { op: 'handoff', url }, signal)))
          }, signal)
          return attempt(retry)
        }))
      list.append(row)
    }
  }
  refresh()
  root.append(element('h3', 'Workspaces'), name, control('Save current tabs', async () => {
    const workspaceName = name.value
    const tabs = await host.orderedTabs({ signal })
    if (!live()) return
    store.save(workspaceName, capture(tabs, host.activePage()))
    status.textContent = 'Saved'
    refresh()
  }), element('p', 'Save up to ' + MAX_TABS + ' HTTP(S) tabs without credentials, queries or fragments.'), list, results, status)
  return () => lifetime.abort()
}
