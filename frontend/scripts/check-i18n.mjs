// Run: npm run i18n:check
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const src = fileURLToPath(new URL('../src/', import.meta.url))
const errors = []
const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const path = join(dir, entry.name)
  return entry.isDirectory() ? files(path) : [path]
})
const parse = (path) => ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true)
const keyList = (keys) => [...new Set(keys)].sort().join(', ')
const placeholders = (message) => keyList([...message.matchAll(/\{(\w+)\}/g)].map(([, name]) => name))

function messageSignature(value) {
  if (ts.isStringLiteralLike(value)) return { kind: 'text', fields: placeholders(value.text) }
  if (!ts.isObjectLiteralExpression(value)) return null

  const forms = new Map()
  for (const form of value.properties) {
    if (!ts.isPropertyAssignment(form) || !ts.isIdentifier(form.name) || !ts.isStringLiteralLike(form.initializer)) return null
    const category = form.name.text
    if (!/^(zero|one|two|few|many|other)$/.test(category) || forms.has(category)) return null
    forms.set(category, placeholders(form.initializer.text))
  }
  const fallback = forms.get('other')
  if (!fallback || !forms.has('one') || !fallback.split(', ').includes('n') || [...forms.values()].some((fields) => fields !== fallback)) return null
  return { kind: 'plural', fields: fallback }
}

function catalog(language) {
  const file = parse(join(src, 'locales', `${language}.ts`))
  const declaration = file.statements.filter(ts.isVariableStatement)
    .flatMap((statement) => [...statement.declarationList.declarations])
    .find((variable) => variable.name.getText(file) === language)
  const initializer = declaration.initializer
  const messages = ts.isSatisfiesExpression(initializer) ? initializer.expression : initializer
  const entries = new Map()
  for (const property of messages.properties) {
    if (!ts.isPropertyAssignment(property) || !ts.isStringLiteral(property.name)) {
      errors.push(`${language}: use a literal message ID`)
      continue
    }
    const id = property.name.text
    if (!/^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/.test(id)) errors.push(`${language}: invalid message ID ${id}`)
    if (entries.has(id)) errors.push(`${language}: duplicate message ID ${id}`)
    const signature = messageSignature(property.initializer)
    if (!signature) errors.push(`${language}: invalid message for ${id}`)
    entries.set(id, signature)
  }
  return entries
}

const en = catalog('en')
const es = catalog('es')
const used = new Set()
for (const path of files(src).filter((file) => /\.tsx?$/.test(file))) {
  const file = parse(path)
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 't') {
      const [id, vars] = node.arguments
      const location = `${path}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}`
      if (!id || !ts.isStringLiteralLike(id)) {
        errors.push(`${location}: t() must use a literal message ID`)
      } else {
        used.add(id.text)
        const expected = en.get(id.text)?.fields
        const fields = vars && ts.isObjectLiteralExpression(vars) ? vars.properties.map((property) => {
          const name = property.name
          return name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : null
        }) : []
        if (vars && (!ts.isObjectLiteralExpression(vars) || fields.includes(null))) {
          errors.push(`${location}: use named object properties for ${id.text}`)
        } else if (expected !== undefined && keyList(fields) !== expected) {
          errors.push(`${location}: ${id.text} expects placeholders [${expected}], got [${keyList(fields)}]`)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
}

for (const [language, entries] of [['en', en], ['es', es]]) {
  for (const id of used) if (!entries.has(id)) errors.push(`${language}: missing ${id}`)
  for (const id of entries.keys()) if (!used.has(id)) errors.push(`${language}: unused ${id}`)
}
for (const [id, signature] of en) {
  const translated = es.get(id)
  if (signature && translated && (signature.kind !== translated.kind || signature.fields !== translated.fields)) {
    errors.push(`${id}: message type or placeholders differ between en and es`)
  }
}

if (errors.length) {
  console.error(errors.join('\n'))
  process.exitCode = 1
}
