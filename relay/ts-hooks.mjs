/** Module hooks for ts-register.mjs: transpile .ts sources with the TypeScript compiler. */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import * as tsNs from 'typescript'

const ts = tsNs.default ?? tsNs

if (typeof ts.transpileModule !== 'function') {
  throw new Error(
    'The installed "typescript" package does not expose transpileModule (TypeScript 7+?). ' +
      'Install a 5.x/6.x copy: npm i -D typescript@5',
  )
}

export async function load(url, context, nextLoad) {
  if (!url.endsWith('.ts') || !url.startsWith('file:')) return nextLoad(url, context)

  const filePath = fileURLToPath(url)
  const source = await readFile(filePath, 'utf8')

  const { outputText } = ts.transpileModule(source, {
    fileName: filePath,
    compilerOptions: {
      module: 'ESNext',
      target: 'ES2022',
      sourceMap: false,
    },
  })

  return { format: 'module', shortCircuit: true, source: outputText }
}