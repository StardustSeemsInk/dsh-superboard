#!/usr/bin/env node
/**
 * Register the board's two prefix routes against a real HTTP server and ask for files that are
 * definitely on disk.
 *
 * The point is to separate two questions that look alike from the outside:
 *
 *   - does `kind: 'prefix'` work at all, and
 *   - does *this* handler serve the file it says it serves?
 *
 * The running GUI answers 404 for both, and the same 404 comes back from a path the handler
 * rejects and a path it should accept. Only a direct test can say which side is wrong.
 *
 * Usage: node video/tools/probe-prefix.mjs
 */

import { createServer } from 'node:http'

import {
  MERMAID_ROUTE,
  PDF_ASSETS_ROUTE,
  PDF_MODULE_ROUTE,
  LIVE_ROUTE,
  readPdfManifest,
  readRuntimeManifest,
  registerRuntimeRoutes,
} from '../../src/runtime.js'
import { LiveSources } from '../../src/live.js'

/** A plugin context whose `webServer` is a real node http server. */
function hostContext() {
  const routes = []
  const server = createServer((req, res) => {
    // The same dispatch an `exact` or `prefix` route implies: exact matches the pathname,
    // prefix matches any path that starts with it.
    for (const route of routes) {
      const pathname = new URL(req.url ?? '/', 'http://x').pathname
      const hit = route.kind === 'exact' ? pathname === route.path : pathname.startsWith(route.path)
      if (hit) {
        route.handler(req, res)
        return
      }
    }
    res.writeHead(404)
    res.end('no route')
  })

  const ctx = {
    logger: { warn: (m) => console.log('  warn:', m), error: (m) => console.log('  error:', m) },
    effect: (factory) => {
      factory()
    },
    webServer: {
      register: (route) => {
        routes.push(route)
        return () => {}
      },
    },
  }

  return { ctx, server, routes }
}

const { ctx, server, routes } = hostContext()
registerRuntimeRoutes(ctx, { read: () => undefined, latest: () => undefined }, new LiveSources())

console.log('registered routes:')
for (const r of routes) console.log(`  ${r.kind.padEnd(6)} ${r.path}`)

const pdf = readPdfManifest()
const mermaid = readRuntimeManifest()
console.log(`pdf manifest: ${pdf ? pdf.version : 'undefined'}`)
console.log(`mermaid manifest: ${mermaid ? mermaid.version : 'undefined'}`)

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`

// The route ends in `assets/` and the handler prepends that segment itself, so a request URL is
// the route plus a path *inside* the asset tree — not the route plus the tree's own name.
const ASSET = 'standard_fonts/FoxitDingbats.pfb'

const cases = [
  ['exact   mermaid bundle', MERMAID_ROUTE, 200],
  ['exact   pdf module', PDF_MODULE_ROUTE, 200],
  ['prefix  pdf asset (real file)', PDF_ASSETS_ROUTE + ASSET, 200],
  ['prefix  pdf asset (missing file)', `${PDF_ASSETS_ROUTE}cmaps/nope.bcmap`, 404],
  ['prefix  pdf asset (traversal)', `${PDF_ASSETS_ROUTE}../package.json`, 404],
  ['prefix  live source, bad name', `${LIVE_ROUTE}bad name`, 400],
]

let failed = 0
for (const [label, path, want] of cases) {
  const url = base + encodeURI(path)
  let got
  try {
    const res = await fetch(url, { method: 'GET' })
    got = res.status
    await res.arrayBuffer()
  } catch (error) {
    got = `fetch failed: ${error.message}`
  }
  const ok = got === want
  if (!ok) failed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label.padEnd(32)} want ${want}  got ${got}`)
}

server.close()
console.log(failed === 0 ? '\nall routes behave' : `\n${failed} route(s) misbehaved`)
process.exitCode = failed === 0 ? 0 : 1
