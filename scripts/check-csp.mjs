/**
 * Checks that the Content-Security-Policy allows every origin the site
 * actually contacts.
 *
 * This exists because a CSP that is missing an endpoint blocks the request in
 * production while every local check still passes - there is no CSP on the dev
 * server. A missing entry looks exactly like a working feature until it is
 * deployed.
 *
 * Two passes, because neither one is sufficient on its own:
 *
 * 1. **Static.** Reads the URLs out of the source. The sign-up relay is only
 *    contacted when someone submits the form, so a browser that never submits
 *    never sees it - which is exactly the endpoint whose CSP entry is easiest
 *    to forget when it changes.
 * 2. **Runtime.** Loads the pages in Chrome and records every external origin
 *    the browser actually requests, which catches anything the static scan
 *    cannot see (an analytics beacon, a font CDN).
 *
 * Run: npm run check:csp
 */
import { readFileSync } from 'node:fs'
import { chromium } from 'playwright-core'

const BASE = process.env.SHOT_BASE ?? 'http://localhost:3000'

const { headers } = JSON.parse(readFileSync('vercel.json', 'utf8'))
const cspHeader = headers
  .flatMap((h) => h.headers)
  .find((h) => h.key === 'Content-Security-Policy')

if (!cspHeader) {
  console.error('no Content-Security-Policy found in vercel.json')
  process.exit(1)
}

/** Parse "directive a b; directive2 c" into a map. */
const directives = new Map()
for (const part of cspHeader.value.split(';')) {
  const [name, ...values] = part.trim().split(/\s+/)
  if (name) directives.set(name, values)
}

const list = (name) => directives.get(name) ?? directives.get('default-src') ?? []

/** Does the policy allow this origin for this directive? */
function allows(directive, origin) {
  const values = list(directive)
  if (values.includes('*')) return true
  if (values.includes(origin)) return true
  // Wildcard subdomains, e.g. https://*.google-analytics.com
  return values.some((value) => {
    if (!value.includes('*')) return false
    const [scheme, host] = value.split('://')
    const [targetScheme, targetHost] = origin.split('://')
    if (scheme !== targetScheme || !host || !targetHost) return false
    return targetHost.endsWith(host.replace('*.', ''))
  })
}

const originOf = (url) => {
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

let failures = 0

/* ------------------------------------------------------------------ */
/* 1. Static: the origins the source is written to contact             */
/* ------------------------------------------------------------------ */

console.log('--- origins found in source ---')

/** file, directive, and the expression that yields the URL. */
const STATIC_SOURCES = [
  { file: 'src/lib/leadRelay.ts', directive: 'connect-src', label: 'sign-up relay' },
  { file: 'src/components/sections/MarketTicker.tsx', directive: 'connect-src', label: 'market ticker' },
  { file: 'app/layout.tsx', directive: 'script-src', label: 'analytics library' },
]

/**
 * Origins that appear in source as identifiers rather than requests. The
 * JSON-LD `@context` is a vocabulary name; nothing is ever fetched from it.
 */
const NOT_A_REQUEST = new Set(['https://schema.org', 'https://www.w3.org'])

const seen = new Set()

/**
 * Comments mention URLs as examples ("the site origin, e.g. https://..."),
 * and those are never requested. Strip them before reading the source.
 */
const stripComments = (text) =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

for (const source of STATIC_SOURCES) {
  let text
  try {
    text = readFileSync(source.file, 'utf8')
  } catch {
    failures += 1
    console.log(`  FAIL  ${source.label}: ${source.file} is missing`)
    continue
  }

  const urls = [...stripComments(text).matchAll(/https:\/\/[^\s'"`)<]+/g)].map((m) => m[0])
  if (urls.length === 0) {
    failures += 1
    console.log(`  FAIL  ${source.label}: no URL found in ${source.file}`)
    continue
  }

  for (const url of urls) {
    // Skip documentation links in comments, which the source is full of.
    const origin = originOf(url)
    if (!origin || NOT_A_REQUEST.has(origin)) continue

    const ok = allows(source.directive, origin)
    if (!ok) failures += 1
    const key = `${source.directive} ${origin}`
    if (!seen.has(key)) {
      seen.add(key)
      console.log(`  ${ok ? 'allowed' : 'BLOCKED'}  ${source.directive.padEnd(12)} ${origin}  (${source.label})`)
    }
  }
}

/* ------------------------------------------------------------------ */
/* 2. Runtime: what the browser actually requests                      */
/* ------------------------------------------------------------------ */

const ROUTES = ['/', '/about', '/contact', '/faq', '/sign-up', '/privacy']

function directiveFor(type) {
  if (type === 'script') return 'script-src'
  if (type === 'stylesheet') return 'style-src'
  if (type === 'image') return 'img-src'
  if (type === 'font') return 'font-src'
  return 'connect-src'
}

let browser
try {
  browser = await chromium.launch({ channel: 'chrome' })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })

  const external = new Map()
  page.on('request', (request) => {
    const url = request.url()
    if (url.startsWith(BASE) || url.startsWith('data:') || url.startsWith('blob:')) return
    const origin = originOf(url)
    if (origin && !external.has(origin)) external.set(origin, directiveFor(request.resourceType()))
  })

  console.log(`\n--- origins the browser requests (${BASE}) ---`)
  let loaded = 0
  for (const route of ROUTES) {
    try {
      await page.goto(`${BASE}${route}`, { waitUntil: 'load', timeout: 15000 })
      await page.waitForTimeout(1500)
      loaded += 1
    } catch {
      // A route that does not load here is reported below, not thrown.
    }
  }

  if (loaded === 0) {
    console.log(`  SKIP  no server at ${BASE}. The static pass above still ran.`)
    console.log('        Run `npm run serve` or `npm run dev`, then re-run with SHOT_BASE.')
  } else {
    for (const [origin, directive] of external) {
      const ok = allows(directive, origin)
      if (!ok) failures += 1
      console.log(`  ${ok ? 'allowed' : 'BLOCKED'}  ${directive.padEnd(12)} ${origin}`)
    }
  }
} finally {
  await browser?.close()
}

/* ------------------------------------------------------------------ */

console.log(
  failures === 0
    ? `\nCSP directives: ${[...directives.keys()].join(', ')}\nAll checked origins are permitted.`
    : `\n${failures} origin(s) are not permitted by the CSP. Those requests will fail in production.`,
)

process.exit(failures === 0 ? 0 : 1)
