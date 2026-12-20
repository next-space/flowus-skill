#!/usr/bin/env node
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skillName = 'flowus-cli';
const packageName = 'flowus-skill';
const productName = 'FlowUs';
const commandName = 'flowus';
const tokenEnv = 'FLOWUS_TOKEN';
const installUrl = 'https://cdn2.flowus.cn/flowus-cli/install';
const windowsInstallUrl = 'https://cdn2.flowus.cn/flowus-cli/install.ps1';
const forbiddenTerms = ['Build' + 'in', 'build' + 'in', 'BUILD' + 'IN'];

const errors = [];

await requireFile('README.md');
await requireFile('package.json');
await requireFile(`skills/${skillName}/SKILL.md`);
await requireFile(`skills/${skillName}/agents/openai.yaml`);
await rejectPath('.agents/plugins');
await rejectPath('.claude-plugin');
await rejectPath('.codex-plugin');

const packageJson = await parseJson('package.json');
expectEqual(packageJson.name, packageName, 'package.json name');
expectEqual(packageJson.private, true, 'package.json private');
expectEqual(packageJson.scripts?.check, 'node scripts/validate-skill.mjs', 'package.json scripts.check');

const skill = await readText(`skills/${skillName}/SKILL.md`);
if (!skill.includes(`name: ${skillName}`)) {
  errors.push(`skills/${skillName}/SKILL.md frontmatter name must be ${skillName}.`);
}
if (skill.includes('license:')) {
  errors.push(`skills/${skillName}/SKILL.md must not override ClawHub's MIT-0 license.`);
}
if (!skill.includes('metadata:\n  openclaw:')) {
  errors.push(`skills/${skillName}/SKILL.md must declare ClawHub runtime metadata.`);
}
if (!skill.includes(productName) || !skill.includes(commandName) || !skill.includes(tokenEnv)) {
  errors.push(`skills/${skillName}/SKILL.md must describe ${productName}, ${commandName}, and ${tokenEnv}.`);
}
for (const expected of [
  installUrl,
  windowsInstallUrl,
  `command -v ${commandName}`,
  `${commandName} version`,
  `${commandName} update`,
  `${commandName} --json doctor`,
  `${commandName} --json whoami`,
  `${commandName} --json workspace`,
  `${commandName} --json workspace directory`,
  `${commandName} --json fetch`,
  `${commandName} --json page list`,
  `${commandName} --json page edit`,
  `${commandName} --json page duplicate`,
  `${commandName} --json database view`,
  `${commandName} --json user ls`,
  `${commandName} login --browser`,
  `${commandName} --json login --manual`,
  `${commandName} api ls --plain`,
  `${commandName} api --docs`,
  `${commandName} api --spec`,
  `${commandName} --json api call`,
  `${commandName} markdown get`,
  `${commandName} markdown put`,
  `${commandName} --json file upload`,
  'FLOWUS_INSTALL_DIR',
  'FLOWUS_VERSION',
  'FLOWUS_CLI_RELEASE_BASE_URL',
  'FLOWUS_BASE_URL',
  'FLOWUS_CONFIG_DIR',
]) {
  expectIncludes(skill, expected, `skills/${skillName}/SKILL.md`);
}

expectIncludes(skill, 'references/append-blocks.md', 'append recipe link');
const recipe = await readText(`skills/${skillName}/references/append-blocks.md`);
const nested = JSON.parse(recipe.split('```json')[1].split('```')[0]);
const toggle = nested.children[0];
const table = toggle.children[0];
const row = table.children[0];
expectEqual(toggle.type, 'toggle', 'parent type');
expectEqual(table.type, 'table', 'nested table');
expectEqual(row.type, 'table_row', 'row type');
expectEqual(row.table_row.cells.length, table.table.table_width, 'row width');
expectEqual(row.table_row.cells[0][0].type, 'text', 'cell type');
expectIncludes(recipe, commandName + '_append_block_children', 'MCP append help');

const collaboration = 'references/collaboration.md';
expectIncludes(skill, collaboration, 'collaboration recipe link');
await requireFile(`skills/${skillName}/${collaboration}`);

const nativeReference = await readText('skills/flowus-cli/references/native-database-fields.md');
const nativeBodies = [...nativeReference.matchAll(/\x60\x60\x60json\n([\s\S]*?)\n\x60\x60\x60/g)];
if (nativeBodies.length !== 5) errors.push('Native database recipe must contain its five complete JSON request files.');
for (const [, body] of nativeBodies) {
  try { JSON.parse(body); } catch { errors.push('Native database recipe contains invalid JSON.'); }
}

const blockRecipe = await readText('skills/flowus-cli/references/block-own-text.md');
for (const term of ['callout.rich_text', 'toggle.rich_text', 'placeholder', 'block get', 'block children', 'Do not clear or rebuild', 'Markdown']) {
  expectIncludes(blockRecipe, term, 'block own-text recipe');
}
const blockBodies = [...blockRecipe.matchAll(/\x60\x60\x60json\n([\s\S]*?)\n\x60\x60\x60/g)].map(([, body]) => JSON.parse(body));
if (blockBodies.length !== 2 || !blockBodies[0].children[0].children[0].callout.rich_text.length || !blockBodies[1].callout.rich_text.length) {
  errors.push('Block recipe must provide nested own-text creation and a local callout patch.');
}

// Keep the shipped one-call create payloads usable without a schema migration.
for (const template of ['travel', 'journal', 'reading']) {
  const body = await parseJson(`skills/${skillName}/templates/memory/${template}.json`);
  expectEqual(body.parent?.page_id, 'AUTHORIZED_PARENT_PAGE_ID', `${template} explicit parent`);
  expectEqual(body.default_view_title, '全部记录', `${template} initial view`);
  expectEqual(Object.values(body.properties || {}).filter(p => p.type === 'title').length, 1, `${template} title count`);
  for (const [name, type] of Object.entries({ '内容': 'rich_text', '记录时间': 'date', '来源 Agent': 'rich_text', '来源会话': 'rich_text', '来源链接': 'url', '事件键': 'rich_text', '已失效': 'checkbox', '取代记录 ID': 'rich_text' })) {
    expectEqual(body.properties?.[name]?.type, type, `${template} ${name}`);
  }
  for (const property of Object.values(body.properties || {})) {
    if (!['title', 'rich_text', 'date', 'url', 'checkbox', 'select'].includes(property.type)) errors.push(`${template}: unsupported memory property`);
  }
}
expectIncludes(skill, 'references/memory-templates.md', 'memory recipe link');
await requireFile(`skills/${skillName}/references/memory-templates.md`);

const openaiYaml = await readText(`skills/${skillName}/agents/openai.yaml`);
for (const field of ['display_name', 'short_description', 'default_prompt']) {
  if (!new RegExp(`^\\s*${field}:`, 'm').test(openaiYaml)) {
    errors.push(`skills/${skillName}/agents/openai.yaml must include interface.${field}.`);
  }
}
if (!openaiYaml.includes(`$${skillName}`)) {
  errors.push(`skills/${skillName}/agents/openai.yaml default_prompt must mention $${skillName}.`);
}
expectIncludes(openaiYaml, 'install', `skills/${skillName}/agents/openai.yaml`);
expectIncludes(openaiYaml, productName, `skills/${skillName}/agents/openai.yaml`);

for (const file of await listFiles(root)) {
  const relativeFile = path.relative(root, file).split(path.sep).join('/');
  if (relativeFile === '.git' || relativeFile.startsWith('.git/')) continue;
  const content = await readFile(file, 'utf8');
  for (const term of forbiddenTerms) {
    if (content.includes(term)) {
      errors.push(`${relativeFile} must not mention "${term}".`);
    }
  }
}

if (errors.length > 0) {
  process.stderr.write(`Skill validation failed:\n${errors.map((error) => `- ${error}`).join('\n')}\n`);
  process.exit(1);
}

process.stdout.write(`${productName} skill validation passed.\n`);

async function requireFile(relativePath) {
  try {
    const stats = await stat(path.join(root, relativePath));
    if (!stats.isFile()) {
      errors.push(`${relativePath} must be a file.`);
    }
  } catch {
    errors.push(`${relativePath} is required.`);
  }
}

async function rejectPath(relativePath) {
  try {
    await stat(path.join(root, relativePath));
    errors.push(`${relativePath} must not exist.`);
  } catch {
    // Missing is expected.
  }
}

async function parseJson(relativePath) {
  try {
    return JSON.parse(await readText(relativePath));
  } catch {
    errors.push(`${relativePath} must be valid JSON.`);
    return {};
  }
}

function expectEqual(actual, expected, label) {
  if (actual !== expected) {
    errors.push(`${label} must be ${JSON.stringify(expected)}.`);
  }
}

function expectIncludes(actual, expected, label) {
  if (typeof actual !== 'string' || !actual.includes(expected)) {
    errors.push(`${label} must include ${expected}.`);
  }
}

async function readText(relativePath) {
  return readFile(path.join(root, relativePath), 'utf8');
}

async function listFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const childPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      files.push(...await listFiles(childPath));
    } else if (entry.isFile()) {
      files.push(childPath);
    }
  }
  return files;
}
