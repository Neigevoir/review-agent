/**
 * GitHub 版 PR Review Agent（Phase 2）
 * - 工具全部走 GitHub REST API（用内置 GITHUB_TOKEN，最小权限）
 * - 在 GitHub Action 里跑（见 .github/workflows/review-pr.yml）
 * - 只从环境变量读配置：GITHUB_TOKEN / DEEPSEEK_API_KEY / REPO / PR_NUMBER
 *
 * 安全性：
 * - 用 GitHub 内置 GITHUB_TOKEN（仓库作用域、自动过期），不创建任何个人 token
 * - 工作流 permissions 只给 contents:read + pull-requests:write
 * - DeepSeek key 来自 GitHub Secret，不进仓库
 */
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))

// 本地开发时可选加载 .env（生产由 GitHub Action 注入 env，此时不依赖 .env）
try {
  if (!process.env.GITHUB_TOKEN) process.loadEnvFile(join(__dirname, '.env'))
} catch {}

const GITHUB_TOKEN = process.env.GITHUB_TOKEN
const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY
const REPO = process.env.REPO // 形如 "owner/repo"
const PR_NUMBER = process.env.PR_NUMBER
const MODEL = 'deepseek-chat'
const DS_URL = 'https://api.deepseek.com/chat/completions'

const GITHUB = 'https://api.github.com'
const gh = () => ({
  Authorization: `Bearer ${GITHUB_TOKEN}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
})
const ghJson = () => ({ ...gh(), 'Content-Type': 'application/json' })

// ---------- 缓存 ----------
let PR_INFO = null
let PR_FILES = null
const contentCache = new Map()

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts)
  if (!res.ok) {
    const t = await res.text()
    throw new Error(`GitHub API ${res.status} ${url}\n${t.slice(0, 300)}`)
  }
  return res.json()
}

async function getPrInfo() {
  if (PR_INFO) return PR_INFO
  PR_INFO = await fetchJson(`${GITHUB}/repos/${REPO}/pulls/${PR_NUMBER}`, { headers: gh() })
  return PR_INFO
}

async function getPrFiles() {
  if (PR_FILES) return PR_FILES
  const files = await fetchJson(`${GITHUB}/repos/${REPO}/pulls/${PR_NUMBER}/files?per_page=100`, {
    headers: gh(),
  })
  PR_FILES = files.map((f) => f.filename)
  return PR_FILES
}

async function readFileContent(path) {
  if (contentCache.has(path)) return contentCache.get(path)
  const info = await getPrInfo()
  const sha = info.head.sha
  const res = await fetch(
    `${GITHUB}/repos/${REPO}/contents/${encodeURIComponent(path)}?ref=${sha}`,
    { headers: gh() }
  )
  if (!res.ok) throw new Error(`read_file ${path}: ${res.status}`)
  const j = await res.json()
  const text = Buffer.from(j.content, 'base64').toString('utf8')
  const withLines = text.split('\n').map((l, i) => `${i + 1}: ${l}`).join('\n')
  contentCache.set(path, withLines)
  return withLines
}

// ---------- tools（GitHub API） ----------
const TOOL_DEFS = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List the files changed in this PR.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a file (line-numbered) at the PR head commit.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Path relative to repo root.' } },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_code',
      description: 'Search the changed files for a case-insensitive substring.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'submit_review',
      description: 'Submit your final review findings. Call ONCE when done.',
      parameters: {
        type: 'object',
        properties: {
          findings: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                file: { type: 'string' },
                line: { type: 'number' },
                severity: { type: 'string', enum: ['critical', 'warning', 'info'] },
                title: { type: 'string' },
                reason: { type: 'string' },
                suggestion: { type: 'string' },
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

const findings = []
const impls = {
  list_files: async () => getPrFiles(),
  read_file: async ({ path }) => readFileContent(path),
  search_code: async ({ query }) => {
    const out = []
    for (const f of await getPrFiles()) {
      try {
        const text = await readFileContent(f)
        text.split('\n').forEach((l, i) => {
          if (l.toLowerCase().includes(query.toLowerCase())) {
            out.push({ file: f, line: i + 1, text: l.trim().slice(0, 120) })
          }
        })
      } catch {}
    }
    return out.slice(0, 80)
  },
  submit_review: async ({ findings: f }) => {
    f.forEach((x) => findings.push(x))
    return { ok: true, recorded: f.length }
  },
}

const SYSTEM_PROMPT = `You are a senior code reviewer. Review the files changed in this PR for REAL bugs, security issues, and code-quality problems.

Focus on genuine issues:
- Security: XSS (unsafe reflection of user input), injection, missing authorization, plaintext passwords, hardcoded secrets, permissive CORS, unsafe eval.
- Correctness: unvalidated input, async errors without try/catch, logic bugs.
- Resource: timers/listeners never cleaned up.

Rules:
- Only report concrete, real issues. False positives are penalized heavily.
- Be specific: file + approximate line + severity (critical/warning/info) + title + why it matters + concrete fix.
- Use read_file for each changed file, search_code for related code.
- Avoid style nitpicks and speculative concerns.
- When done, call submit_review ONCE with all findings.`

// ---------- 模型调用 ----------
async function callModel(messages) {
  const res = await fetch(DS_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${DEEPSEEK_API_KEY}` },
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
  if (!data.choices?.[0]) throw new Error('No choices in DeepSeek response')
  return data
}

// ---------- Agent 循环 ----------
async function runAgent(maxIterations = 12) {
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    {
      role: 'user',
      content: `Review PR #${PR_NUMBER} in ${REPO}. Use list_files to see changed files, read_file to inspect them, search_code for context. When done, submit your review with submit_review.`,
    },
  ]

  let iterations = 0
  let tokens = 0
  while (iterations < maxIterations) {
    iterations++
    const data = await callModel(messages)
    if (data.usage) tokens += data.usage.prompt_tokens + data.usage.completion_tokens
    const msg = data.choices[0].message
    messages.push(msg)
    if (msg.tool_calls?.length) {
      for (const tc of msg.tool_calls) {
        let args = {}
        try { args = JSON.parse(tc.function.arguments || '{}') } catch {}
        let result
        try { result = await impls[tc.function.name](args) } catch (e) { result = { error: String(e.message || e) } }
        messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result) })
      }
    } else {
      break
    }
  }
  return { iterations, tokens }
}

// ---------- 把 findings 写回 PR（总结性 review） ----------
function dedupe(fs) {
  const seen = new Set()
  return fs.filter((f) => {
    const k = `${f.file}|${(f.title || '').toLowerCase().slice(0, 40)}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

async function postReview(findings) {
  const body = findings
    .map(
      (f) =>
        `**${(f.severity || 'info').toUpperCase()}** \`${f.file}:${f.line || '?'}\` — ${f.title}\n` +
        `- ${f.reason || ''}\n` +
        (f.suggestion ? `- 建议：${f.suggestion}` : '')
    )
    .join('\n\n')
  await fetchJson(`${GITHUB}/repos/${REPO}/pulls/${PR_NUMBER}/reviews`, {
    method: 'POST',
    headers: ghJson(),
    body: JSON.stringify({ body, event: 'COMMENT' }),
  })
}

// ---------- 入口 ----------
async function main() {
  if (!GITHUB_TOKEN) throw new Error('缺少 GITHUB_TOKEN')
  if (!DEEPSEEK_API_KEY) throw new Error('缺少 DEEPSEEK_API_KEY')
  if (!REPO) throw new Error('缺少 REPO (owner/repo)')
  if (!PR_NUMBER) throw new Error('缺少 PR_NUMBER')

  const info = await getPrInfo()
  console.log(`审查 PR #${PR_NUMBER} "${info.title}" @ ${REPO}`)

  const { iterations, tokens } = await runAgent()
  const uniq = dedupe(findings)

  console.log(`迭代 ${iterations} 次，${tokens} tokens，${uniq.length} 条 findings`)
  if (uniq.length === 0) {
    console.log('没有发现问题，跳过评论。')
    return
  }
  await postReview(uniq)
  console.log(`已发布 review 评论（${uniq.length} 条）`)
}

main().catch((e) => {
  console.error('❌ 失败:', e?.message || e)
  process.exit(1)
})
