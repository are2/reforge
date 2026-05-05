import { getConflictDetails } from '../git/gitConflicts'
import type { AiSettings, ConflictBlock } from '../../shared/types'

const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses'
const OPENAI_CONFLICT_MODEL = 'gpt-5.4-mini'
const MAX_PROMPT_CHARS = 90000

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

export async function resolveConflictWithAi(
  repoPath: string,
  filePath: string,
  settings: AiSettings,
): Promise<string> {
  if (settings.provider !== 'openai' || !settings.openAiApiKey.trim()) {
    throw new Error('AI conflict resolution is disabled')
  }

  const details = await getConflictDetails(repoPath, filePath)
  const prompt = [
    `Resolve the Git merge conflicts in ${filePath}.`,
    'Return the complete resolved file content only.',
    'Do not include conflict markers, markdown fences, commentary, or explanations.',
    'Preserve stable code exactly unless a conflict requires nearby integration.',
    '',
    'Full current file with conflict markers:',
    details.blocks.map((block) => {
      if (block.type === 'stable') return block.content
      return [
        `<<<<<<< ${block.oursHeader || 'Ours'}`,
        block.ours || '',
        '=======',
        block.theirs || '',
        `>>>>>>> ${block.theirsHeader || 'Theirs'}`,
      ].join('\n')
    }).join(''),
    '',
    'Structured conflict context:',
    formatConflictBlocks(details.blocks),
  ].join('\n')

  const clippedPrompt = prompt.length > MAX_PROMPT_CHARS
    ? `${prompt.slice(0, MAX_PROMPT_CHARS)}\n\n[Prompt truncated for length. Resolve using available context.]`
    : prompt

  const response = await fetch(OPENAI_RESPONSES_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${settings.openAiApiKey.trim()}`,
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
