import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { convertV4MiniflareOptions, Miniflare } from "miniflare"

const DIST = join(import.meta.dirname, "..", "dist")
export const SECRET = "a secret for tests, long enough to sign"

/** The Worker that `wrangler deploy --dry-run` left in dist, with its data in `dir`. */
export async function run(dir) {
  const script = await readFile(join(DIST, "worker.js"), "utf8")
  const wasm = script.match(/"\.\/([^"]+\.wasm)"/)[1]
  const options = convertV4MiniflareOptions({
    modulesRoot: DIST,
    modules: [
      { type: "ESModule", path: join(DIST, "worker.js"), contents: script },
      { type: "CompiledWasm", path: join(DIST, wasm), contents: await readFile(join(DIST, wasm)) },
    ],
    compatibilityDate: "2026-12-01",
    durableObjects: { HEMO: { className: "Instance", useSQLite: true } },
    d1Databases: ["DB"],
    r2Buckets: ["ARCHIVE"],
    queueProducers: { AUDIT: "bank-audit" },
    bindings: { HEMO_SECRET: SECRET, TELL_KEY: "key" },
  })
  const mf = new Miniflare({ ...options, resourcePersistencePath: dir })
  await mf.ready
  return mf
}
