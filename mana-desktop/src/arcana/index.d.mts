// Arcana panel modules from 16388291b136755c4ba15909211ed899653b3295.
export interface Action { op: string; pageId?: string; url?: string; ref?: string; value?: string; before?: string }
export interface Result { ok: boolean; code?: string; pageId?: string; snapshot?: { revision: string }; tabs?: unknown[] }
interface Host {
  profile: string;
  storage: Pick<Storage, "getItem" | "setItem">;
  activePage(): string;
  orderedTabs(options: { signal: AbortSignal }): Promise<unknown[]>;
  client: { snapshot(pageId: string, options: { signal: AbortSignal }): Promise<unknown> };
  dispatch(action: Action, signal: AbortSignal): Promise<Result>;
}
export function inspector(): {
  observe(action: Action, invoke: () => Promise<Result>, dispatched?: boolean): Promise<Result>;
  clear(): void;
};
export function mount(root: HTMLElement, host: Host, session: ReturnType<typeof inspector>): () => void;
