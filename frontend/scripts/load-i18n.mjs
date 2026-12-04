// Load the production translator for the node-based component tests.
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'

export function loadI18n(language = 'en') {
  function load(path, globals = {}) {
    const source = readFileSync(new URL(`../src/${path}.ts`, import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS },
    })
    const exports = {}
    vm.runInNewContext(outputText, { exports, ...globals })
    return exports
  }

  const catalogs = { './locales/en': load('locales/en'), './locales/es': load('locales/es') }
  return load('i18n', {
    require: (name) => catalogs[name],
    document: { documentElement: {} },
    navigator: { languages: [language] },
  })
}
