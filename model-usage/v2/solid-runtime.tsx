/**
 * model-usage — Solid runtime access for non-JSX v2 modules.
 *
 * The OpenCode plugin host rewrites `solid-js` to its own runtime copy only in
 * files the Solid loader transforms. That loader is a `.tsx` onLoad hook: a
 * plain `.ts` module importing `solid-js` directly relies on Bun's bare-package
 * `onResolve`, which the runtime plugin explicitly cannot guarantee. In the
 * deployed tree (`~/.config/opencode/plugins/model-usage`) there is no
 * `node_modules`, so the unresolved import throws:
 *
 *   Cannot find package 'solid-js' imported from .../v2/quota-store.ts
 *
 * Keeping the import inside this `.tsx` shim means the Solid loader rewrites it
 * to the host runtime module, so plain `.ts` stores can still create signals.
 * `bun test` is unaffected: `solid-js` is mocked there before this module loads.
 */

export { createSignal } from "solid-js"
