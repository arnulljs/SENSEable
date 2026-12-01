import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const ROOT = path.dirname(fileURLToPath(import.meta.url))

// Fingerprint of the source the dashboard is built from: every file under
// src/ and public/, plus index.html, package.json and this file. Written into
// the built page as <meta name="senseable-source">, so you can tell which source a
// site is running wherever it was built. The bundle's own hash isn't enough:
// Vercel builds with the project's env vars, the laptop with SENSEable/.env, so
// the same source gives different file names. SENSEable-API
// scripts/drift-check.mjs imports this function and compares.
export function sourceFingerprint(root = ROOT) {
  const files = []
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.isFile()) files.push(p)
    }
  }
  walk(path.join(root, 'src'))
  walk(path.join(root, 'public'))
  for (const f of ['index.html', 'package.json', 'vite.config.js']) files.push(path.join(root, f))
  const h = createHash('sha256')
  for (const f of files.map((f) => path.relative(root, f).split(path.sep).join('/')).sort()) {
    h.update(`${f}\0`)
    h.update(fs.readFileSync(path.join(root, f)))
    h.update('\0')
  }
  return h.digest('hex').slice(0, 16)
}

const stampSource = () => ({
  name: 'senseable-source-stamp',
  transformIndexHtml: (html) =>
    html.replace('</head>', `  <meta name="senseable-source" content="${sourceFingerprint()}" />\n  </head>`),
})

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), stampSource()],
})
