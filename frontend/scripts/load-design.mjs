import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import ts from 'typescript'

// Render the real shared components in the isolated page/handler tests.
const source = readFileSync(new URL('../src/design.tsx', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
})
export const design = {}
vm.runInNewContext(outputText, { exports: design, require: createRequire(import.meta.url) })
