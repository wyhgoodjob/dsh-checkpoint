/**
 * Copy the browser half into `lib/`.
 *
 * `src/client.js` is authored already in the form the Web boot graph needs: one
 * classic-script `window.__ModuleLoader__.load({ id, factory })` registration
 * whose id equals the package name. `tsc` only compiles the Host half, so the
 * client artifact is a copy rather than an emit.
 */
import { copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
mkdirSync(join(root, 'lib'), { recursive: true })
copyFileSync(join(root, 'src', 'client.js'), join(root, 'lib', 'client.js'))
