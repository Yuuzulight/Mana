import { mountInspector } from './inspector.mjs'
import { mountRoutines } from './routines.mjs'
import { mountWorkspaces } from './workspaces.mjs'

export { inspector } from './inspector.mjs'

export function mount(root, host, session) {
  const panel = document.createElement('section')
  const observed = Object.create(host)
  observed.client = session.wrap(host.client)
  observed.dispatch = (action, signal) => session.observe(action, () => host.dispatch(action, signal), true)
  const reset = mountRoutines(panel, observed)
  const disposeWorkspaces = mountWorkspaces(panel, observed)
  const unsubscribe = mountInspector(panel, session)
  root.append(panel)
  return () => {
    disposeWorkspaces()
    unsubscribe()
    reset()
    panel.remove()
  }
}
