import { getConflictDetails } from '../git/gitConflicts'
import { runGit } from '../git/gitRunner'
import type { AiSettings, ConflictBlock } from '../../shared/types'
import fs from 'node:fs/promises'
import path from 'node:path'

const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses'
const OPENAI_CONFLICT_MODEL = 'gpt-5.4-mini'
const MAX_PROMPT_CHARS = 120000
const MAX_CONTEXT_FILE_CHARS = 12000
const MAX_SIDE_FILE_CHARS = 24000
const MAX_RELATED_FILES = 8
const MAX_USAGE_HITS = 40

interface OpenAiResponse {
  output_text?: string
  output?: Array<{
    content?: Array<{
      text?: string
    }>
  }>
  error?: {
    message?: string
  }
}

interface RepositoryContext {
  packageScripts: string
  recentCommits: string
  relatedFiles: Array<{ path: string, reason: string, content: string }>
  usageHints: string
}

interface SemanticHints {
  prompt: string
  requiredTerms: string[]
}

function extractOpenAiText(response: OpenAiResponse): string {
  if (typeof response.output_text === 'string') {
    return response.output_text.trim()
  }

  const content = response.output
    ?.flatMap((item) => item.content ?? [])
    .map((part) => part.text)
    .filter((text): text is string => typeof text === 'string')
    .join('\n')
    .trim()

  return content ?? ''
}

function stripCodeFence(content: string): string {
  return content
    .replace(/^```[^\n]*\n?/i, '')
    .replace(/\n?```$/i, '')
    .trim()
}

function formatConflictBlocks(blocks: ConflictBlock[]): string {
  return blocks.map((block, index) => {
    if (block.type === 'stable') {
      return [
        `--- Stable block ${index + 1} ---`,
        block.content,
      ].join('\n')
    }

    return [
      `--- Conflict block ${index + 1} ---`,
      `Ours (${block.oursHeader || 'HEAD'}):`,
      block.ours || '',
      '',
      block.base ? 'Base:' : '',
      block.base || '',
      block.base ? '' : '',
      `Theirs (${block.theirsHeader || 'incoming'}):`,
      block.theirs || '',
    ].filter((line) => line !== '').join('\n')
  }).join('\n\n')
}

function formatSideSnapshots(details: { base: string, ours: string, theirs: string }): string {
  return [
    'Base version before either side changed it:',
    clip(details.base || '(base version unavailable)', MAX_SIDE_FILE_CHARS),
    '',
    'Ours version:',
    clip(details.ours || '(ours version unavailable)', MAX_SIDE_FILE_CHARS),
    '',
    'Theirs version:',
    clip(details.theirs || '(theirs version unavailable)', MAX_SIDE_FILE_CHARS),
  ].join('\n')
}

function formatSemanticMergeGuidance(): string {
  return [
    'Semantic merge guidance:',
    '- Treat ours and theirs as two sets of intended changes from the base, not as a winner-takes-all choice.',
    '- If one side renames or replaces a domain concept from the base and the other side adds behavior around the old name, preserve the rename and adapt the added behavior to the new name.',
    '- Do not keep both an old name and its replacement unless both sides intentionally preserve both as separate concepts.',
    '- If one side adds enum members, union variants, validation cases, pricing rules, feature branches, or supported modes, keep those additions unless they directly contradict the other side.',
    '- If both sides change constants or formatting labels, choose the side whose surrounding branch intent and recent commit message best explains that change.',
    '- The final file must compile and must not contain obsolete references to renamed symbols.',
  ].join('\n')
}

function unique<T>(items: T[]): T[] {
  return Array.from(new Set(items))
}

const IGNORED_RENAME_TERMS = new Set([
  'class',
  'const',
  'decimal',
  'def',
  'enum',
  'export',
  'false',
  'function',
  'import',
  'interface',
  'namespace',
  'new',
  'private',
  'public',
  'return',
  'string',
  'throw',
  'true',
  'type',
  'using',
  'var',
  'void',
])

function extractMergeTerms(source: string): Set<string> {
  const identifierTerms = Array.from(source.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)).map((match) => match[0])
  const stringTerms = Array.from(source.matchAll(/["']([^"']+)["']/g))
    .flatMap((match) => match[1].split(/[^A-Za-z0-9_]+/))

  return new Set([...identifierTerms, ...stringTerms]
    .filter((term) => term.length >= 3)
    .filter((term) => !IGNORED_RENAME_TERMS.has(term.toLowerCase()))
    .filter((term) => !/^[0-9_]+$/.test(term)))
}

function addRenameCounts(
  counts: Map<string, number>,
  oldTerms: string[],
  newTerms: string[],
) {
  if (oldTerms.length === 0 || oldTerms.length > 3 || newTerms.length === 0 || newTerms.length > 3) return

  for (const oldTerm of oldTerms) {
    for (const newTerm of newTerms) {
      if (oldTerm.toLowerCase() === newTerm.toLowerCase()) continue
      const key = `${oldTerm}\u0000${newTerm}`
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
  }
}

function addTermCounts(counts: Map<string, number>, terms: string[]) {
  for (const term of terms) {
    counts.set(term, (counts.get(term) ?? 0) + 1)
  }
}

function formatCountedTerms(counts: Map<string, number>): string[] {
  return Array.from(counts.entries())
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .map(([term]) => term)
}

function inferSemanticHints(blocks: ConflictBlock[], baseContent: string): SemanticHints {
  const baseTerms = extractMergeTerms(baseContent)
  const oursRenameCounts = new Map<string, number>()
  const theirsRenameCounts = new Map<string, number>()
  const oursAdditionCounts = new Map<string, number>()
  const theirsAdditionCounts = new Map<string, number>()

  for (const block of blocks) {
    if (block.type !== 'conflict') continue

    const oursTerms = extractMergeTerms(block.ours || '')
    const theirsTerms = extractMergeTerms(block.theirs || '')
    const blockBaseTerms = new Set([...baseTerms, ...extractMergeTerms(block.base || '')])

    const oursOldTerms = Array.from(theirsTerms).filter((term) => blockBaseTerms.has(term) && !oursTerms.has(term))
    const oursNewTerms = Array.from(oursTerms).filter((term) => !blockBaseTerms.has(term) && !theirsTerms.has(term))
    addRenameCounts(oursRenameCounts, oursOldTerms, oursNewTerms)
    addTermCounts(oursAdditionCounts, oursNewTerms)

    const theirsOldTerms = Array.from(oursTerms).filter((term) => blockBaseTerms.has(term) && !theirsTerms.has(term))
    const theirsNewTerms = Array.from(theirsTerms).filter((term) => !blockBaseTerms.has(term) && !oursTerms.has(term))
    addRenameCounts(theirsRenameCounts, theirsOldTerms, theirsNewTerms)
    addTermCounts(theirsAdditionCounts, theirsNewTerms)
  }

  const renameReplacements = new Set<string>()
  const renameHints = [
    ...Array.from(oursRenameCounts.entries())
      .filter(([, count]) => count >= 2)
      .map(([key, count]) => {
        const [oldTerm, newTerm] = key.split('\u0000')
        renameReplacements.add(newTerm)
        return `- Ours appears to rename ${oldTerm} to ${newTerm} across ${count} conflict blocks. Adapt incoming changes that still use ${oldTerm} to ${newTerm}; do not keep ${oldTerm} unless it is clearly a separate new concept.`
      }),
    ...Array.from(theirsRenameCounts.entries())
      .filter(([, count]) => count >= 2)
      .map(([key, count]) => {
        const [oldTerm, newTerm] = key.split('\u0000')
        renameReplacements.add(newTerm)
        return `- Theirs appears to rename ${oldTerm} to ${newTerm} across ${count} conflict blocks. Adapt our changes that still use ${oldTerm} to ${newTerm}; do not keep ${oldTerm} unless it is clearly a separate new concept.`
      }),
  ]

  const addedTerms = unique([
    ...formatCountedTerms(oursAdditionCounts),
    ...formatCountedTerms(theirsAdditionCounts),
  ]).filter((term) => !renameReplacements.has(term))

  const additionHints = addedTerms.map((term) => (
    `- ${term} appears to be a repeated new concept added by one branch. Preserve it in the resolved file unless it directly conflicts with another required rename.`
  ))

  const hints = [
    renameHints.length ? ['Probable rename hints:', ...renameHints].join('\n') : '',
    additionHints.length ? ['Required addition hints:', ...additionHints].join('\n') : '',
  ].filter(Boolean).join('\n\n')

  return {
    prompt: hints,
    requiredTerms: addedTerms,
  }
}

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n[truncated]`
}

function normalizeRepoPath(filePath: string): string {
  return filePath.split(path.sep).join('/')
}

function stripExtension(filePath: string): string {
  return filePath.replace(/\.[^/.]+$/, '')
}

function candidateImportPaths(source: string): string[] {
  const matches = Array.from(source.matchAll(/(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)/g))
  return matches
    .map((match) => match[1] || match[2])
    .filter((specifier) => specifier.startsWith('.'))
}

async function fileExists(fullPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(fullPath)
    return stat.isFile()
  } catch {
    return false
  }
}

async function resolveImportPath(repoPath: string, fromFile: string, specifier: string): Promise<string | null> {
  const fromDir = path.dirname(fromFile)
  const raw = normalizeRepoPath(path.posix.normalize(path.posix.join(fromDir, specifier)))
  const candidates = [
    raw,
    `${raw}.ts`,
    `${raw}.tsx`,
    `${raw}.js`,
    `${raw}.jsx`,
    `${raw}.json`,
    path.posix.join(raw, 'index.ts'),
    path.posix.join(raw, 'index.tsx'),
    path.posix.join(raw, 'index.js'),
    path.posix.join(raw, 'index.jsx'),
  ]

  for (const candidate of candidates) {
    if (await fileExists(path.join(repoPath, candidate))) {
      return candidate
    }
  }
  return null
}

async function readRepoFile(repoPath: string, repoFilePath: string): Promise<string | null> {
  try {
    const fullPath = path.join(repoPath, repoFilePath)
    const buffer = await fs.readFile(fullPath)
    if (buffer.includes(0)) return null
    return clip(buffer.toString('utf-8'), MAX_CONTEXT_FILE_CHARS)
  } catch {
    return null
  }
}

async function getPackageScripts(repoPath: string): Promise<string> {
  const packageJson = await readRepoFile(repoPath, 'package.json')
  if (!packageJson) return ''

  try {
    const parsed = JSON.parse(packageJson) as { scripts?: Record<string, string>, dependencies?: Record<string, string>, devDependencies?: Record<string, string> }
    const scripts = parsed.scripts ?? {}
    const relevantDeps = { ...parsed.dependencies, ...parsed.devDependencies }
    const testLibraries = Object.keys(relevantDeps).filter((name) => /test|vitest|jest|mocha|playwright|cypress|testing-library/i.test(name))

    return [
      'package.json scripts:',
      Object.entries(scripts).map(([name, command]) => `- ${name}: ${command}`).join('\n') || '(none)',
      '',
      testLibraries.length ? `Detected test-related packages: ${testLibraries.join(', ')}` : '',
    ].filter(Boolean).join('\n')
  } catch {
    return `package.json could not be parsed:\n${packageJson}`
  }
}

async function getRecentCommits(repoPath: string, filePath: string): Promise<string> {
  const [fileHistory, branchHistory] = await Promise.all([
    runGit(repoPath, ['log', '--oneline', '--decorate', '-n', '12', '--', filePath]),
    runGit(repoPath, ['log', '--oneline', '--decorate', '-n', '12']),
  ])

  return [
    fileHistory.exitCode === 0 && fileHistory.stdout.trim()
      ? `Recent commits touching this file:\n${fileHistory.stdout.trim()}`
      : '',
    branchHistory.exitCode === 0 && branchHistory.stdout.trim()
      ? `Recent branch commits:\n${branchHistory.stdout.trim()}`
      : '',
  ].filter(Boolean).join('\n\n')
}

function possibleTestPaths(filePath: string): string[] {
  const dir = path.posix.dirname(filePath)
  const ext = path.posix.extname(filePath)
  const base = path.posix.basename(filePath, ext)
  const withoutExt = stripExtension(filePath)

  return unique([
    `${withoutExt}.test${ext}`,
    `${withoutExt}.spec${ext}`,
    path.posix.join(dir, `${base}.test${ext}`),
    path.posix.join(dir, `${base}.spec${ext}`),
    path.posix.join(dir, '__tests__', `${base}.test${ext}`),
    path.posix.join(dir, '__tests__', `${base}.spec${ext}`),
    path.posix.join('tests', `${base}.test${ext}`),
    path.posix.join('tests', `${base}.spec${ext}`),
  ])
}

function extractSymbols(filePath: string, sources: string[]): string[] {
  const base = path.posix.basename(filePath, path.posix.extname(filePath))
  const exported = sources.flatMap((source) => Array.from(source.matchAll(/export\s+(?:class|function|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g)).map((match) => match[1]))
  const declarations = sources.flatMap((source) => Array.from(source.matchAll(/(?:class|function|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g)).map((match) => match[1]))

  return unique([base, ...exported, ...declarations])
    .filter((symbol) => symbol.length >= 4)
    .slice(0, 12)
}

async function getUsageHints(repoPath: string, symbols: string[]): Promise<string> {
  const hints: string[] = []
  for (const symbol of symbols.slice(0, 8)) {
    const result = await runGit(repoPath, ['grep', '-n', '-I', '-F', symbol, '--', '.'])
    if (result.exitCode !== 0 || !result.stdout.trim()) continue

    const lines = result.stdout
      .split('\n')
      .filter((line) => line.trim())
      .slice(0, Math.ceil(MAX_USAGE_HITS / symbols.length))
    if (lines.length) {
      hints.push(`Usages of "${symbol}":\n${lines.join('\n')}`)
    }
  }

  return hints.join('\n\n')
}

async function collectRepositoryContext(repoPath: string, filePath: string, conflictText: string): Promise<RepositoryContext> {
  const packageScripts = await getPackageScripts(repoPath)
  const recentCommits = await getRecentCommits(repoPath, filePath)
  const related: Array<{ path: string, reason: string, content: string }> = []

  const imports = unique(candidateImportPaths(conflictText))
  for (const specifier of imports) {
    if (related.length >= MAX_RELATED_FILES) break
    const resolvedPath = await resolveImportPath(repoPath, filePath, specifier)
    if (!resolvedPath || resolvedPath === filePath) continue
    const content = await readRepoFile(repoPath, resolvedPath)
    if (content) {
      related.push({ path: resolvedPath, reason: `relative import ${specifier}`, content })
    }
  }

  for (const testPath of possibleTestPaths(filePath)) {
    if (related.length >= MAX_RELATED_FILES) break
    if (related.some((file) => file.path === testPath)) continue
    const content = await readRepoFile(repoPath, testPath)
    if (content) {
      related.push({ path: testPath, reason: 'nearby test file', content })
    }
  }

  const symbols = extractSymbols(filePath, [conflictText, ...related.map((file) => file.content)])
  const usageHints = await getUsageHints(repoPath, symbols)

  return {
    packageScripts,
    recentCommits,
    relatedFiles: related,
    usageHints,
  }
}

function formatRepositoryContext(context: RepositoryContext): string {
  return [
    context.packageScripts,
    context.recentCommits,
    context.relatedFiles.length
      ? [
          'Related files:',
          ...context.relatedFiles.map((file) => [
            `--- ${file.path} (${file.reason}) ---`,
            file.content,
          ].join('\n')),
        ].join('\n\n')
      : '',
    context.usageHints ? `Import/export/usage hints:\n${context.usageHints}` : '',
  ].filter(Boolean).join('\n\n')
}

function containsTerm(source: string, term: string): boolean {
  return new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(source)
}

async function requestOpenAiResolution(apiKey: string, prompt: string): Promise<string> {
  const clippedPrompt = prompt.length > MAX_PROMPT_CHARS
    ? `${prompt.slice(0, MAX_PROMPT_CHARS)}\n\n[Prompt truncated for length. Resolve using available context.]`
    : prompt

  const response = await fetch(OPENAI_RESPONSES_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey.trim()}`,
    },
    body: JSON.stringify({
      model: OPENAI_CONFLICT_MODEL,
      instructions: 'You are an expert software engineer resolving Git merge conflicts. Produce only the final file content.',
      input: clippedPrompt,
      store: false,
      max_output_tokens: 12000,
    }),
  })

  const data = await response.json() as OpenAiResponse
  if (!response.ok) {
    throw new Error(data.error?.message || `OpenAI request failed with status ${response.status}`)
  }

  const resolved = stripCodeFence(extractOpenAiText(data))
  if (!resolved) {
    throw new Error('OpenAI returned an empty conflict resolution')
  }

  return resolved
}

export async function resolveConflictWithAi(
  repoPath: string,
  filePath: string,
  settings: AiSettings,
): Promise<string> {
  if (settings.provider !== 'openai' || !settings.openAiApiKey.trim()) {
    throw new Error('AI conflict resolution is disabled')
  }

  const details = await getConflictDetails(repoPath, filePath)
  const conflictText = details.blocks.map((block) => {
    if (block.type === 'stable') return block.content
    return [
      `<<<<<<< ${block.oursHeader || 'Ours'}`,
      block.ours || '',
      '=======',
      block.theirs || '',
      `>>>>>>> ${block.theirsHeader || 'Theirs'}`,
    ].join('\n')
  }).join('')
  const repositoryContext = await collectRepositoryContext(repoPath, filePath, conflictText)
  const semanticHints = inferSemanticHints(details.blocks, details.base)
  const prompt = [
    `Resolve the Git merge conflicts in ${filePath}.`,
    'Return the complete resolved file content only.',
    'Do not include conflict markers, markdown fences, commentary, or explanations.',
    'Preserve stable code exactly unless a conflict requires nearby integration.',
    'Use repository context to decide whether ours, theirs, or a combined result best preserves intended behavior.',
    formatSemanticMergeGuidance(),
    '',
    'Full current file with conflict markers:',
    conflictText,
    '',
    'Merge side snapshots:',
    formatSideSnapshots(details),
    '',
    semanticHints.prompt,
    semanticHints.prompt ? '' : null,
    'Structured conflict context:',
    formatConflictBlocks(details.blocks),
    '',
    'Repository context:',
    formatRepositoryContext(repositoryContext) || '(no additional context found)',
  ].filter((part): part is string => typeof part === 'string').join('\n')

  let resolved = await requestOpenAiResolution(settings.openAiApiKey, prompt)
  const missingRequiredTerms = semanticHints.requiredTerms.filter((term) => !containsTerm(resolved, term))

  if (missingRequiredTerms.length > 0) {
    resolved = await requestOpenAiResolution(settings.openAiApiKey, [
      prompt,
      '',
      'Previous generated resolution failed validation.',
      `It dropped required new concept(s): ${missingRequiredTerms.join(', ')}.`,
      'Generate the complete resolved file again. Preserve those required concepts while still applying any rename hints. Return only the final file content.',
    ].join('\n'))
  }

  return resolved
}
