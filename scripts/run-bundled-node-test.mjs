import { build } from 'esbuild'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [entryPoint] = process.argv.slice(2)
if (!entryPoint) throw new Error('Provide exactly one TypeScript test entry point.')

const directory = await mkdtemp(join(tmpdir(), 'canvas-lab-tests-'))
try {
  const result = await build({
    entryPoints: [entryPoint],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  })
  const entry = join(directory, 'tests.mjs')
  await writeFile(entry, result.outputFiles[0].contents)
  await import(pathToFileURL(entry).href)
} finally {
  await rm(directory, { force: true, recursive: true })
}
