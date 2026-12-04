/**
 * Test-only Solid runtime.
 *
 * `bun test` shares a single module registry across test files, and `solid-js`
 * is not installed next to the tests. Several component-style test files mock
 * `solid-js`; the first registration wins for the whole process. This module
 * publishes one runtime on `globalThis` so every file that mocks `solid-js`
 * resolves to the *same* functions and therefore the same signal graph.
 *
 * The runtime is intentionally synchronous: effects run immediately and
 * re-run on dependency changes, which is enough to exercise the sidebar's
 * throttling / reactivity without a terminal renderer.
 */

export type Subscriber = { subs: Set<EffectNode> }
export type EffectNode = { fn: () => void; deps: Set<Subscriber> }

export interface FakeSolidRuntime {
  createSignal<T>(initial: T): readonly [() => T, (next: T | ((prev: T) => T)) => void]
  createMemo<T>(fn: () => T): () => T
  createEffect(fn: () => void): () => void
  onMount(fn: () => void): void
  onCleanup(fn: () => void): void
  untrack<T>(fn: () => T): T
  createRoot<T>(fn: (dispose: () => void) => T): T
  Show(props: { when?: unknown; fallback?: unknown; children?: unknown }): unknown
  cleanups: Array<() => void>
  flushCleanups(): void
}

function createRuntime(): FakeSolidRuntime {
  let current: EffectNode | null = null
  const cleanups: Array<() => void> = []

  function untrack<T>(fn: () => T): T {
    const prev = current
    current = null
    try {
      return fn()
    } finally {
      current = prev
    }
  }

  function disposeEffect(node: EffectNode) {
    for (const dep of node.deps) dep.subs.delete(node)
    node.deps.clear()
  }

  function runEffect(node: EffectNode) {
    disposeEffect(node)
    const prev = current
    current = node
    try {
      node.fn()
    } finally {
      current = prev
    }
  }

  function createEffect(fn: () => void): () => void {
    const node: EffectNode = { fn, deps: new Set() }
    runEffect(node)
    return () => disposeEffect(node)
  }

  function createSignal<T>(initial: T) {
    let value = initial
    const dep: Subscriber = { subs: new Set() }
    const get = () => {
      if (current) {
        dep.subs.add(current)
        current.deps.add(dep)
      }
      return value
    }
    const set = (next: T | ((prev: T) => T)) => {
      const resolved = typeof next === "function" ? (next as (prev: T) => T)(value) : next
      if (Object.is(resolved, value)) return
      value = resolved
      for (const subscriber of [...dep.subs]) runEffect(subscriber)
    }
    return [get, set] as const
  }

  function createMemo<T>(fn: () => T): () => T {
    const [get, set] = createSignal<T>(undefined as unknown as T)
    createEffect(() => {
      set(fn())
    })
    return get
  }

  function onMount(fn: () => void) {
    fn()
  }

  function onCleanup(fn: () => void) {
    cleanups.push(fn)
  }

  function flushCleanups() {
    while (cleanups.length > 0) cleanups.pop()!()
  }

  function createRoot<T>(fn: (dispose: () => void) => T): T {
    return fn(() => {})
  }

  function Show(props: { when?: unknown; fallback?: unknown; children?: unknown }): unknown {
    const value = typeof props.when === "function" ? (props.when as () => unknown)() : props.when
    if (!value) return props.fallback ?? null
    return typeof props.children === "function" ? (props.children as () => unknown)() : props.children
  }

  return {
    createSignal,
    createMemo,
    createEffect,
    onMount,
    onCleanup,
    untrack,
    createRoot,
    Show,
    cleanups,
    flushCleanups,
  }
}

declare global {
  // eslint-disable-next-line no-var
  var __fakeSolidRuntime: FakeSolidRuntime | undefined
}

export const fakeSolid: FakeSolidRuntime = (globalThis.__fakeSolidRuntime ??= createRuntime())

export const { createSignal, createMemo, createEffect, onMount, onCleanup, untrack } = fakeSolid
