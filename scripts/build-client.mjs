import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const source = fs.readFileSync(path.join(root, 'native/admin-client.js'), 'utf8')
const themeDirectory = path.join(root, 'native/themes')
const themeCss = fs.readdirSync(themeDirectory, {withFileTypes: true})
  .filter(entry => entry.isFile() && entry.name.endsWith('.css'))
  .map(entry => entry.name).sort()
  .map(name => fs.readFileSync(path.join(themeDirectory, name), 'utf8').trimEnd()).join('\n\n')
const themeMarker = "/* @appearance-styles */ ''"
assert.equal(source.split(themeMarker).length, 2, '客户端必须恰好预留一个主题样式入口')
const body = '/* 欧鲸鲸统一客户端；由 scripts/build-client.mjs 从客户端和主题源码生成。 */\n'
  + source.replace(themeMarker, () => JSON.stringify('\n' + themeCss)).trimEnd() + '\n'
assert.equal((body.match(/window\.__ModuleLoader__\.load\(/g) || []).length, 1, '只能注册一个统一客户端')
const output = path.join(root, 'client.js')
if (process.argv.includes('--check')) {
  assert.equal(fs.readFileSync(output, 'utf8'), body, 'client.js 未同步，请运行 npm run build:client')
  console.log('PASS single native settings client is current')
} else {
  fs.writeFileSync(output, body)
  console.log('已拼接唯一客户端 client.js')
}
