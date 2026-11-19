// Installs the user-level Claude Code commands from tools/claude-code/ so they work in every repo:
//   npm run install:commands      (alias: npm run install:next-task)
// Copies each tools/claude-code/*.md -> ~/.claude/commands/<name>.md (overwrites), replacing
// {{FORGE_DESK}} with this repo's absolute path (forward slashes), e.g. for /work-queue's runner.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '..').replace(/\\/g, '/')
const srcDir = resolve(import.meta.dirname, '../tools/claude-code')
const destDir = join(homedir(), '.claude', 'commands')
mkdirSync(destDir, { recursive: true })

for (const file of readdirSync(srcDir).filter((f) => f.endsWith('.md'))) {
  const body = readFileSync(join(srcDir, file), 'utf8').replaceAll('{{FORGE_DESK}}', repoRoot)
  const dest = join(destDir, file)
  writeFileSync(dest, body)
  if (readFileSync(dest, 'utf8') !== body) throw new Error(`copy verification failed: ${dest}`)
  console.log(`Installed /${file.replace(/\.md$/, '')} -> ${dest}`)
}
