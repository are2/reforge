import { runGitOrThrow } from '../git/gitRunner'
import type { AiSettings } from '../../shared/types'

const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses'
const OPENAI_COMMIT_MODEL = 'gpt-5.4-mini'
const MAX_DIFF_CHARS = 60000

interface OpenAiResponse {
  output_text?: string
  output?: Array<{
    type?: string
    content?: Array<{
      type?: string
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

function cleanCommitMessage(message: string): string {
  return message
    .replace(/^```(?:text)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim()
}

async function getStagedDiffPrompt(repoPath: string): Promise<string> {
  const nameStatus = (await runGitOrThrow(repoPath, ['diff', '--cached', '--name-status'])).trim()
  if (!nameStatus) {
    throw new Error('No staged changes to summarize')
  }

  const stat = (await runGitOrThrow(repoPath, ['diff', '--cached', '--stat'])).trim()
  const diff = await runGitOrThrow(repoPath, ['diff', '--cached', '--no-ext-diff', '--unified=80'])
  const clippedDiff = diff.length > MAX_DIFF_CHARS
    ? `${diff.slice(0, MAX_DIFF_CHARS)}\n\n[Diff truncated for length]`
    : diff

  return [
    'Generate one Git commit message for the staged changes below.',
    'Use imperative mood, keep the subject at 72 characters or less, and include a short body only if it adds useful context.',
    'Return only the commit message text.',
    '',
    'Staged files:',
    nameStatus,
    '',
    'Diff stat:',
    stat || '(no stat output)',
    '',
    'Staged diff:',
    clippedDiff || '(no textual diff output; likely binary or mode-only changes)',
  ].join('\n')
}

export async function generateCommitMessage(repoPath: string, settings: AiSettings): Promise<string> {
  if (settings.provider !== 'openai' || !settings.openAiApiKey.trim()) {
    throw new Error('AI commit messages are disabled')
  }

  const prompt = await getStagedDiffPrompt(repoPath)
  const response = await fetch(OPENAI_RESPONSES_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${settings.openAiApiKey.trim()}`,
    },
    body: JSON.stringify({
      model: OPENAI_COMMIT_MODEL,
      instructions: 'You write clear, concise Git commit messages from staged diffs.',
      input: prompt,
      store: false,
      max_output_tokens: 220,
    }),
  })

  const data = await response.json() as OpenAiResponse
  if (!response.ok) {
    throw new Error(data.error?.message || `OpenAI request failed with status ${response.status}`)
  }

  const message = cleanCommitMessage(extractOpenAiText(data))
  if (!message) {
    throw new Error('OpenAI returned an empty commit message')
  }

  return message
}
