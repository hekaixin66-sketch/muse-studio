import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwind from '@tailwindcss/vite'
import { createRequire } from 'node:module'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) {
      walkTsFiles(full, out)
    } else if (entry.endsWith('.tsx') || entry.endsWith('.ts')) {
      out.push(full)
    }
  }
  return out
}

function iconifySubsetPlugin(): Plugin {
  const virtualId = 'virtual:iconify-lucide'
  const resolvedId = '\0' + virtualId
  const srcDir = fileURLToPath(new URL('./src', import.meta.url))
  const require = createRequire(import.meta.url)

  return {
    name: 'iconify-lucide-subset',
    resolveId(id) {
      if (id === virtualId) return resolvedId
    },
    load(id) {
      if (id !== resolvedId) return
      const full = require('@iconify-json/lucide/icons.json') as {
        prefix: string
        width?: number
        height?: number
        icons: Record<string, unknown>
        aliases?: Record<string, { parent: string }>
      }
      const names = new Set<string>()
      for (const file of walkTsFiles(srcDir)) {
        const text = readFileSync(file, 'utf8')
        for (const m of text.matchAll(/lucide:([a-z0-9-]+)/g)) names.add(m[1])
      }
      const icons: Record<string, unknown> = {}
      const aliases: Record<string, { parent: string }> = {}
      const missing: string[] = []
      for (const name of names) {
        if (full.icons[name]) {
          icons[name] = full.icons[name]
        } else if (full.aliases?.[name]) {
          aliases[name] = full.aliases[name]
          const parent = full.aliases[name].parent
          if (full.icons[parent]) icons[parent] = full.icons[parent]
        } else {
          missing.push(name)
        }
      }
      if (missing.length) {
        this.warn(`Missing Iconify lucide icons: ${missing.join(', ')}`)
      }
      return `export default ${JSON.stringify({
        prefix: full.prefix,
        width: full.width ?? 24,
        height: full.height ?? 24,
        icons,
        aliases,
      })}`
    },
  }
}

export default defineConfig({
  plugins: [react(), tailwind(), iconifySubsetPlugin()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:' + (process.env.MUSE_PORT ?? 4317), changeOrigin: false },
    },
  },
})
