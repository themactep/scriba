/*
 * web/vite.config.js — Vite build config for scriba web frontend.
 * Copyright (C) 2025-2026 Josh at WLTechBlog <wltechblog@wanderlounge.net>
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

import { defineConfig } from 'vite'
import { readFileSync } from 'node:fs'

/* Canonical version, so the HTML and the WASM URL cache-bust in step. */
const version = readFileSync(new URL('../VERSION', import.meta.url), 'utf8').trim()

export default defineConfig({
  base: './',
  define: {
    __SCRIBA_VERSION__: JSON.stringify(version),
  },
  plugins: [
    {
      name: 'scriba-version',
      transformIndexHtml(html) {
        return html.replaceAll('__SCRIBA_VERSION__', version)
      },
    },
  ],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
})
