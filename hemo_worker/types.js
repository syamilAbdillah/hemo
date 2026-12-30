#!/usr/bin/env node
// Writes the types of a model for `client.js`, from the compiled model itself:
//
//   npx hemo-types bank.wasm > bank.d.ts
import { readFile } from "node:fs/promises"
import { argv } from "node:process"
import { pathToFileURL } from "node:url"

/** The types of every kind, as JSON Schema: `[{ kind, sort, state, command, event, rejection }]`. */
export function contract(wasm) {
  const input = new TextEncoder().encode('"Contract"')
  let memory, output
  const no = () => { throw new Error("there is no storage here") }
  const { exports } = new WebAssembly.Instance(new WebAssembly.Module(wasm), { env: {
    hemo_input: (at, size) => new Uint8Array(memory.buffer, at >>> 0, size >>> 0).set(input),
    hemo_output: (at, size) => { output = new TextDecoder().decode(new Uint8Array(memory.buffer, at >>> 0, size >>> 0)) },
    hemo_get: no, hemo_take: no, hemo_put: no, hemo_drop: no, hemo_wipe: no,
  } })
  memory = exports.memory
  exports.__wasm_call_ctors?.()
  exports.hemo_call(input.length)
  return JSON.parse(output)
}

const name = (x) => (/^[A-Za-z_$][\w$]*$/.test(x) ? x : JSON.stringify(x))

/** JSON Schema, as far as Blood uses it, as a TypeScript type. It fails on what it does not know. */
function type(s) {
  if (s === true || Object.keys(s).length === 0) return "unknown"
  if (s.const !== undefined) return JSON.stringify(s.const)
  if (s.enum) return s.enum.map((x) => JSON.stringify(x)).join(" | ")
  const many = s.oneOf ?? s.anyOf
  if (many) return [...new Set(many.map(type))].join(" | ")
  if (Array.isArray(s.type)) return [...new Set(s.type.map((t) => type({ ...s, type: t })))].join(" | ")
  if (s.type === "string") return "string"
  if (s.type === "integer" || s.type === "number") return "number"
  if (s.type === "boolean") return "boolean"
  if (s.type === "null") return "null"
  if (s.type === "array") return s.prefixItems ? `[${s.prefixItems.map(type).join(", ")}]` : `Array<${type(s.items ?? {})}>`
  if (s.type === "object") {
    const fields = Object.entries(s.properties ?? {})
    if (!fields.length) return s.additionalProperties && s.additionalProperties !== true ? `Record<string, ${type(s.additionalProperties)}>` : "Record<string, never>"
    return `{ ${fields.map(([k, v]) => `${name(k)}${(s.required ?? []).includes(k) ? "" : "?"}: ${type(v)}`).join("; ")} }`
  }
  throw new Error(`hemo-types does not know ${JSON.stringify(s)}`)
}

/** What a server writes has every field, also those a client may leave out. */
const whole = (s) => {
  if (Array.isArray(s)) return s.map(whole)
  if (s === null || typeof s !== "object") return s
  const out = Object.fromEntries(Object.entries(s).map(([k, v]) => [k, k === "const" || k === "enum" || k === "required" ? v : k === "properties" ? Object.fromEntries(Object.entries(v).map(([n, x]) => [n, whole(x)])) : whole(v)]))
  return s.properties ? { ...out, required: Object.keys(s.properties) } : out
}

export function types(all) {
  const kinds = all.map((x) => `  ${name(x.kind)}: {
    sort: "${x.sort}"
    state: ${type(whole(x.state))}
    command: ${x.sort === "View" ? "never" : type(x.command)}
    event: ${type(whole(x.event))}
    rejection: ${type(whole(x.rejection))}
  }`)
  return `// Made by hemo-types. Do not edit.\nexport type Contract = {\n${kinds.join("\n")}\n}\n`
}

if (argv[1] && import.meta.url === pathToFileURL(argv[1]).href || argv[1]?.endsWith("hemo-types")) {
  if (!argv[2]) { console.error("usage: hemo-types MODEL.wasm > MODEL.d.ts"); process.exit(2) }
  process.stdout.write(types(contract(await readFile(argv[2]))))
}
