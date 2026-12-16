// Check the public reference against VS Code's actual contribution points.
// Run with npm run test:docs from the repository root.
const { readFileSync, readdirSync, existsSync } = require('node:fs');
const { dirname, resolve } = require('node:path');
const { contributes } = require('../package.json');
const read = file => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const failures = [];
const properties = new Map([contributes.configuration].flat().flatMap(section => Object.entries(section.properties)));
const commands = new Set(contributes.commands.map(command => command.command));
const titles = new Set(contributes.commands.map(command => command.category + ': ' + command.title));
const seen = new Set();
const reference = read('docs/settings.md');

for (const block of reference.split(/^#{3,6} /m)) {
  const name = block.match(/^`(protobuf\.[\w.]+)`\n/)?.[1];
  if (!name) continue;
  if (seen.has(name)) failures.push(`duplicate setting ${name}`);
  seen.add(name);
  if (!properties.has(name)) continue;
  const expected = JSON.stringify(properties.get(name).default);
  const actual = block.match(/^\s*- \*\*Default\*\*: `([^`]*)`/m)?.[1];
  if (actual !== expected) failures.push(`${name} must document default ${expected}`);
}
for (const key of properties.keys()) if (!seen.has(key)) failures.push(`missing setting ${key}`);
const files = [
  'README.md',
  'CONTRIBUTING.md',
  ...readdirSync('docs')
    .filter(file => file.endsWith('.md'))
    .map(file => 'docs/' + file),
].filter(file => existsSync(file));
for (const file of files) {
  const text = read(file);
  for (const [, title] of text.matchAll(/(?:`|\*\*)(Protobuf: [^`*\n]+)(?:`|\*\*)/g)) {
    if (!titles.has(title)) failures.push(`${file} unknown palette command ${title}`);
  }
  for (const [, key] of text.matchAll(/["`](protobuf\.[\w.]+)["`]/g)) {
    if (!properties.has(key) && !commands.has(key)) failures.push(`${file} unknown key ${key}`);
  }
  for (const [, link] of text.replace(/```[^]*?```/g, '').matchAll(/\]\(([^\s#)]+)/g)) {
    if (!/^[\w+.-]+:/.test(link) && !existsSync(resolve(dirname(file), decodeURIComponent(link)))) {
      failures.push(`${file} missing link ${link}`);
    }
  }
}
if (failures.length) {
  console.error(failures.join('\n'));
  process.exitCode = 1;
} else {
  console.log(
    `Checked ${seen.size} settings and defaults, palette references and local links in ${files.length} files.`
  );
}
