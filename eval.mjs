/**
 * 确定性评测：让 agent 审 demo-repo，统计它抓到多少注入的 bug
 * - Recall（抓 bug 率）= 抓到的 bug 数 / 注入 bug 总数
 * - Precision（finding 中真实命中的比例）= 命中 golden 的 finding 数 / 总 finding 数
 *   （注：这里"命中"是关键词匹配，若 agent 发现了 golden 里没标注的真实问题会算成误报，
 *     生产级评测可换成 LLM-as-judge。）
 */
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runAgent } from './agent.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const golden = JSON.parse(readFileSync(join(__dirname, 'golden.json'), 'utf8'))
const demoRoot = join(__dirname, 'demo-repo')

const total = golden.bugs.length
const report = { caught: [], missed: [], findings: 0, truePositives: 0, tokens: 0, iterations: 0 }

// 去重（同一文件+标题只算一次）
function dedupe(findings) {
  const seen = new Set()
  return findings.filter((f) => {
    const key = `${f.file}|${(f.title || '').toLowerCase().slice(0, 40)}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function matchesBug(finding, bug) {
  if (finding.file !== bug.file) return false
  const text = `${finding.title || ''} ${finding.reason || ''} ${finding.suggestion || ''}`.toLowerCase()
  return bug.keywords.some((k) => text.includes(k.toLowerCase()))
}

const { findings, iterations, tokenUsage } = await runAgent({
  root: demoRoot,
  changedFiles: golden.meta.changedFiles,
  maxIterations: 12,
})

const uniq = dedupe(findings)

const matchedBugIds = new Set()
// 每个 bug 是否被至少一条 finding 命中（Recall）
for (const b of golden.bugs) {
  if (uniq.some((f) => matchesBug(f, b))) matchedBugIds.add(b.id)
}
// 每条 finding 是否命中某个 bug（Precision）
for (const f of uniq) {
  if (golden.bugs.some((b) => matchesBug(f, b))) report.truePositives++
}

report.findings = uniq.length
report.iters = iterations
report.tokens = tokenUsage.prompt + tokenUsage.completion

// ---------- 输出 ----------
console.log('\n========== 评测报告 ==========\n')
console.log(`Agent 循环迭代 ${iterations} 次，约 ${report.tokens} tokens`)
console.log(`Agent 共报 ${uniq.length} 条 finding\n`)

console.log('— 抓到的 bug —')
for (const id of golden.bugs.map((b) => b.id)) {
  const bug = golden.bugs.find((b) => b.id === id)
  if (matchedBugIds.has(bug.id)) console.log(`  ✅ ${bug.id}  ${bug.file}  ${bug.title}`)
}
console.log('\n— 漏掉的 bug —')
for (const bug of golden.bugs) {
  if (!matchedBugIds.has(bug.id)) console.log(`  ❌ ${bug.id}  ${bug.file}  ${bug.title}`)
}

const recall = matchedBugIds.size / total
const precision = report.findings > 0 ? report.truePositives / report.findings : 0
console.log('\n' + '='.repeat(46))
console.log(`Recall（抓 bug 率）   ${Math.round(recall * 100)}%   (${matchedBugIds.size}/${total})`)
console.log(`Precision（命中率）   ${Math.round(precision * 100)}%   (${report.truePositives}/${report.findings})`)
console.log(`误报数  ${report.findings - report.truePositives} 条`)
console.log('='.repeat(46))

// 逐条打印 agent 实际 findings，方便人工核查
console.log('\n— agent 原始 findings —')
uniq.forEach((f) =>
  console.log(`  [${f.severity}] ${f.file}:${f.line || '?'}  ${f.title} | ${(f.reason || '').slice(0, 70)}`)
)
