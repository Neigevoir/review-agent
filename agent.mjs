/**
 * AI 代码审查 Agent（核心）
 * - DeepSeek function calling 循环（手写，透明）
 * - 工具集：list_files / read_file / search_code / submit_review
 * - 本次跑在「本地 demo-repo」上做确定性评测；下一步把工具换成 GitHub API 实现即可接到真实 PR
 *
 * 零依赖：只用 node:fs / node:path / 内置 fetch / process.loadEnvFile
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))

// 加载 bobolo/.env（拿 DEEPSEEK_API_KEY）
try {
  process.loadEnvFile(join(__dirname, '..', '.env'))
} catch {}

const API_KEY = process.env.DEEPSEEK_API_KEY
const MODEL = 'deepseek-chat'
const BASE = 'https://api.deepseek.com/chat/completions'

// ---------- function calling 工具 schema ----------
const TOOL_DEFS = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List the files in the repository (optionally under a directory).',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string', description: 'Directory relative to repo root (default: root).' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a file, with line numbers. Use this to inspect the code of a file.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'File path relative to repo root.' } },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_code',
      description: 'Search all files for a case-insensitive substring. Returns matching files + lines.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Case-insensitive substring to search.' } },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'submit_review',
      description: 'Submit your final review findings. Call this ONCE when you are done, with all findings.',
      parameters: {
        type: 'object',
        properties: {
          findings: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                file: { type: 'string', description: 'File path relative to repo root.' },
                line: { type: 'number', description: 'Approximate line number.' },
                severity: { type: 'string', enum: ['critical', 'warning', 'info'] },
                title: { type: 'string', description: 'Short title of the issue.' },
                reason: { type: 'string', description: 'Why this is a real problem.' },
                suggestion: { type: 'string', description: 'Concrete fix.' },
              },
              required: ['file', 'severity', 'title', 'reason'],
            },
          },
        },
        required: ['findings'],
      },
    },
  },
]

const SYSTEM_PROMPT = `You are a senior code reviewer. Review the changed files for REAL bugs, security issues, and code-quality problems.

Focus on genuine issues a careful human reviewer would flag:
- Security: XSS (unsafe reflection of user input), injection, insecure auth (missing authorization, plaintext passwords, hardcoded secrets), permissive CORS, unsafe eval.
- Correctness: unvalidated input (NaN/injection in params/query), async errors without try/catch (unhandled promise rejection), bugs in filtering/comparison logic.
- Resource: timers/listeners never cleaned up.

Rules (strict):
- Only report concrete, real issues. False positives are penalized heavily — do NOT invent problems.
- Be specific: cite file + approximate line + severity (critical/warning/info) + title + why it matters + a concrete fix.
- Use read_file to read each changed file, search_code to find related usage, list_files to understand structure.
- Avoid style nitpicks, speculative concerns, or "could be improved" without a concrete problem.
- When you have finished reviewing, call the submit_review tool ONCE with all your findings.`

// ---------- 工具实现（本地 repo） ----------
function listFiles(root) {
  const out = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const p = join(dir, entry)
      if (statSync(p).isDirectory()) {
        if (entry === 'node_modules' || entry === '.git') continue
        walk(p)
      } else {
        out.push(p)
      }
    }
  }
  walk(root)
  return out
}

function buildTools(root) {
  const findings = []
  return {
    findings,
    defs: [],
    impls: {
      list_files: ({ dir } = {}) => {
        const base = dir ? resolve(root, dir) : root
        return listFiles(base).map((p) => relative(root, p))
      },
      read_file: ({ path }) => {
        const full = resolve(root, path)
        const content = readFileSync(full, 'utf8')
        return content
          .split('\n')
          .map((line, i) => `${i + 1}: ${line}`)
          .join('\n')
      },
      search_code: ({ query }) => {
        const out = []
        for (const f of listFiles(root)) {
          const lines = readFileSync(f, 'utf8').split('\n')
          lines.forEach((l, i) => {
            if (l.toLowerCase().includes(query.toLowerCase())) {
              out.push({ file: relative(root, f), line: i + 1, text: l.trim().slice(0, 120) })
            }
          })
        }
        return out.slice(0, 80)
      },
      submit_review: ({ findings: f } = {}) => {
        f.forEach((x) => findings.push(x))
        return { ok: true, recorded: f.length }
      },
    },
  }
}

// ---------- 模型调用 ----------
async function callModel(messages) {
  const res = await fetch(BASE, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({
      model: MODEL,
      messages,
      tools: TOOL_DEFS,
      tool_choice: 'auto',
      temperature: 0.2,
      max_tokens: 2000,
    }),
  })
  const data = await res.json()
  if (data.error) throw new Error(`DeepSeek error: ${data.error.message}`)
  if (!data.choices || !data.choices[0]) throw new Error('No choices in DeepSeek response')
  return data
}

// ---------- Agent 循环 ----------
export async function runAgent({ root, changedFiles, maxIterations = 12 }) {
  if (!API_KEY) throw new Error('缺少 DEEPSEEK_API_KEY')

  const { findings, impls } = buildTools(root)
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    {
      role: 'user',
      content: `A pull request changed these files:\n${changedFiles.map((f) => `- ${f}`).join('\n')}\n\nReview them. You can read files, search for context, and inspect related code. When finished, submit your review with the submit_review tool.`,
    },
  ]

  let iterations = 0
  let tokenUsage = { prompt: 0, completion: 0 }
  let lastAction = null

  while (iterations < maxIterations) {
    iterations++
    const data = await callModel(messages)
    if (data.usage) {
      tokenUsage.prompt += data.usage.prompt_tokens || 0
      tokenUsage.completion += data.usage.completion_tokens || 0
    }
    const msg = data.choices[0].message
    messages.push(msg)

    if (msg.tool_calls && msg.tool_calls.length) {
      lastAction = msg.tool_calls.map((tc) => tc.function.name)
      for (const tc of msg.tool_calls) {
        const name = tc.function.name
        let args = {}
        try {
          args = JSON.parse(tc.function.arguments || '{}')
        } catch {}
        let result
        try {
          result = await impls[name](args)
        } catch (e) {
          result = { error: String(e.message || e) }
        }
        messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result) })
      }
    } else {
      // 模型给出最终文本，说明它认为审完了
      lastAction = msg.content ? 'final-text' : null
      break
    }
  }

  return { findings, iterations, tokenUsage, lastAction }
}
