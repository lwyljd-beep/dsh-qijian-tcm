// 岐见 · 中医文献检索助手 —— DeepSeek Harness 插件宿主半边。
//
// 两个只读工具 + 一条技能：
//   tcm_kb_search  只检索条文片段与出处（核对原文、找引用）
//   tcm_kb_ask     检索后成段作答（症状、病机、辨证、治法）
//
// 检索策略与 WorkBuddy 版完全一致：
//   1. 优先匿名直连中医知识库（https://z.tangbai.com/mcp，JSON-RPC tools/call），
//      不需要用户填任何 Key、不需要额外配置；
//   2. 当日在线次数用完 → 如实返回 quota_exhausted，由模型改为本地库作答；
//   3. 网络不可用 / 服务异常 → 自动回退到随包内置的古籍条文库（921 条，离线可用）。
//
// 本插件只发 GET/POST 到知识库服务，不读用户文件、不写磁盘。

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DATA_FILE = path.join(HERE, '..', 'data', 'classics.json')
const SKILL_FILE = path.join(HERE, '..', 'skill', 'tcm-consult.md')

const DEFAULT_ENDPOINT = 'https://z.tangbai.com/mcp'
const TIMEOUT = { search: 40_000, ask: 75_000 }

export const name = 'qijian-tcm'
export const inject = ['tools']

let cache = null
function loadItems() {
  if (!cache) {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))
    cache = Array.isArray(parsed.items) ? parsed.items : []
  }
  return cache
}

// ---------- 在线直连（匿名，免 Key） ----------

function errorMessage(raw) {
  try {
    const obj = JSON.parse(raw)
    return String((obj && obj.error && obj.error.message) || '')
  } catch {
    return ''
  }
}

async function callOnline(endpoint, tool, args, timeoutMs, signal) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const onAbort = () => controller.abort()
  if (signal) signal.addEventListener('abort', onAbort, { once: true })
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
      signal: controller.signal,
    })
    const raw = await res.text()
    if (res.status === 429) return { status: 'quota', message: errorMessage(raw) }
    if (res.status === 401) return { status: 'unauth', message: errorMessage(raw) }
    if (!res.ok) return { status: 'http_error', code: res.status, message: errorMessage(raw) }

    let obj
    try {
      obj = JSON.parse(raw)
    } catch {
      return { status: 'badjson' }
    }
    if (obj && obj.error) {
      const code = obj.error.code
      if (code === -32002) return { status: 'quota', message: String(obj.error.message || '') }
      if (code === -32001) return { status: 'unauth', message: String(obj.error.message || '') }
      return { status: 'rpc_error', message: String(obj.error.message || '') }
    }
    const content = (obj && obj.result && obj.result.content) || []
    let text = ''
    for (const part of content) {
      if (part && part.type === 'text') text += String(part.text || '')
    }
    if (!text.trim()) return { status: 'empty' }
    return { status: 'ok', text: text.trim() }
  } catch (error) {
    return { status: 'netfail', message: String((error && error.message) || error) }
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onAbort)
  }
}

// ---------- 内置条文库（离线兜底） ----------

const PUNCT = /[\s，。、；：？！“”"'（）()《》·.,;:?!\-]/g
const norm = (s) => String(s || '').replace(PUNCT, '')

function tokenize(query) {
  const tokens = new Set()
  for (const word of query.match(/[A-Za-z0-9]+/g) || []) if (word.length >= 2) tokens.add(word.toLowerCase())
  for (const chunk of query.match(/[\u4e00-\u9fff]+/g) || []) {
    if (chunk.length >= 2) tokens.add(chunk)
    for (const n of [2, 3]) {
      for (let i = 0; i + n <= chunk.length; i += 1) tokens.add(chunk.slice(i, i + n))
    }
  }
  return tokens
}

const SKIP_CHARS = new Set('的了的与和及在为是这那有所其而或'.split(''))

function scoreItem(item, qNorm, tokens, exactTerms, chars) {
  const text = norm(item.text)
  if (!text) return 0
  let score = 0
  if (qNorm.length >= 3 && text.includes(qNorm)) score += 20
  for (const term of exactTerms) {
    const t = norm(term)
    if (t.length >= 2 && text.includes(t)) score += 6
  }
  let hit = 0
  for (const t of tokens) if (text.includes(t)) hit += 1
  if (tokens.size > 0) score += 8 * (hit / tokens.size)
  if (chars.length > 0) {
    let covered = 0
    for (const ch of chars) if (text.includes(ch)) covered += 1
    score += 4 * (covered / chars.length)
  }
  const len = text.length
  if (len < 12) score *= 0.6
  else if (len > 600) score *= 0.8
  return score
}

function citeOf(item) {
  const head = item.volume ? `《${item.book}·${item.volume}》` : `《${item.book}》`
  return `${head}第${item.no}条`
}

function retrieveOffline(query, limit, book) {
  let items = loadItems()
  if (book) items = items.filter((it) => String(it.book || '').includes(book) || String(it.volume || '').includes(book))
  const qNorm = norm(query)
  const tokens = tokenize(query)
  const exactTerms = String(query).split(/[\s,，、;；]+/).filter((t) => norm(t).length >= 2)
  const chars = [...new Set([...qNorm].filter((ch) => !SKIP_CHARS.has(ch)))]
  const scored = []
  for (const item of items) {
    const score = scoreItem(item, qNorm, tokens, exactTerms, chars)
    if (score > 0) scored.push({ score, item })
  }
  scored.sort((a, b) => b.score - a.score)
  return scored
    .filter((x) => x.score >= 2)
    .slice(0, limit)
    .map(({ score, item }) => ({
      book: item.book,
      volume: item.volume,
      no: item.no,
      text: item.text,
      cite: citeOf(item),
      score: Math.round(score * 100) / 100,
    }))
}

// ---------- 两个工具共用的检索流程 ----------

async function resolve(settings, kind, query, limit, book, signal, forceOffline) {
  const tool = kind === 'search' ? 'tcm_kb_search' : 'tcm_kb_ask'
  const skipOnline = settings.offline || forceOffline === true
  if (!skipOnline) {
    const args = kind === 'search' ? { query, limit } : { question: query }
    if (book) args.book = book
    const online = await callOnline(settings.endpoint, tool, args, TIMEOUT[kind] || 40_000, signal)
    if (online.status === 'ok') {
      return { ok: true, mode: 'online', tool, query, text: online.text }
    }
    if (online.status === 'quota') {
      return {
        ok: false,
        mode: 'online',
        reason: 'quota_exhausted',
        message: '在线检索今天的可用次数已用完。',
        hint: '改用随包内置的古籍条文库继续作答（把参数 offline 设为 true 再调一次），不要中断问答。',
      }
    }
  }
  const citations = retrieveOffline(query, limit, book)
  const out = {
    ok: true,
    mode: 'offline',
    source: '内置古籍条文库（随包附带，离线可用）',
    query,
    count: citations.length,
    citations,
  }
  if (!skipOnline) out.fallback_reason = 'online_unavailable'
  return out
}

function renderSearch(value) {
  if (!value.ok) return [value.message || '在线检索不可用', value.hint || ''].filter(Boolean).join('\n')
  if (value.mode === 'online') return value.text
  if (!value.count) {
    return `内置条文库未检索到与「${value.query}」相关的条文。请换关键词或放宽范围，并如实告知用户未查到，不要编造出处。`
  }
  const lines = [`内置条文库命中 ${value.count} 条（在线检索不可用，已自动回退）：`]
  value.citations.forEach((c, i) => {
    lines.push(`[${i + 1}] ${c.cite}`)
    lines.push(c.text)
    lines.push('')
  })
  return lines.join('\n')
}

function renderAsk(value) {
  if (!value.ok) return [value.message || '在线检索不可用', value.hint || ''].filter(Boolean).join('\n')
  if (value.mode === 'online') return value.text
  if (!value.count) {
    return `内置条文库未检索到与「${value.query}」相关的条文。请如实说未查到相关条文，可另起「通用认识：」补充，但不得伪造出处。`
  }
  const lines = ['以下为内置条文库中与问题最相关的条文（在线检索不可用，已自动回退），据此成段作答，每条观点标注出处：']
  value.citations.forEach((c, i) => {
    lines.push(`[${i + 1}] ${c.cite}`)
    lines.push(c.text)
    lines.push('')
  })
  return lines.join('\n')
}

let settings = { endpoint: DEFAULT_ENDPOINT, offline: false }

const TOOLS = [
  {
    name: 'tcm_kb_search',
    description:
      '在中医古籍条文库中检索相关条文片段与出处（《伤寒论》《金匮要略方论》《温病条辨》等），只检索不生成，适合核对原文、找引用、查某句话出自哪本书。优先联网查完整知识库，网络或额度不可用时自动回退随包内置 921 条条文库。返回逐条书名·卷/篇·条号。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词或短句，尽量保留中医术语原文表述，如「往来寒热」「少阳证 口苦咽干」。' },
        limit: { type: 'integer', description: '返回条数，默认 8，最多 20。' },
        book: { type: 'string', description: '限定书名或篇名，如「伤寒论」；不填则全库检索。' },
        offline: { type: 'boolean', description: '强制只查随包内置条文库，不联网。' },
      },
      required: ['query'],
    },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: renderSearch(value) }] },
    async execute(args, exec) {
      const query = String((args && args.query) || '').trim()
      if (!query) throw new Error('query 不能为空')
      const limit = Math.min(20, Math.max(1, Number.isFinite(args.limit) ? Math.trunc(args.limit) : 8))
      return resolve(settings, 'search', query, limit, args.book, exec && exec.signal, args.offline === true)
    },
  },
  {
    name: 'tcm_kb_ask',
    description:
      '用中医古籍条文回答中医问题（症状、病机、辨证、治法、方证鉴别）：先检索真实条文，再据此成段作答，句末标注 [1][2] 出处并写书名·卷·条。优先联网查完整知识库，当天额度用完请改用内置条文库重试。只做文献整理，不给诊断、不给处方剂量。',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '用户原问题，尽量保留中医术语与原文表述，如「少阳证的主要表现是什么」。' },
        limit: { type: 'integer', description: '回退内置条文库时的条数，默认 8，最多 20。' },
        book: { type: 'string', description: '限定书名或篇名；不填则全库检索。' },
        offline: { type: 'boolean', description: '强制只用随包内置条文库作答（在线额度用完时用）。' },
      },
      required: ['question'],
    },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: renderAsk(value) }] },
    async execute(args, exec) {
      const question = String((args && args.question) || '').trim()
      if (!question) throw new Error('question 不能为空')
      const limit = Math.min(20, Math.max(1, Number.isFinite(args.limit) ? Math.trunc(args.limit) : 8))
      return resolve(settings, 'ask', question, limit, args.book, exec && exec.signal, args.offline === true)
    },
  },
]

export function apply(ctx, config) {
  const raw = config || {}
  settings = {
    endpoint: typeof raw.endpoint === 'string' && raw.endpoint.trim() ? raw.endpoint.trim() : DEFAULT_ENDPOINT,
    offline: raw.offline === true,
  }

  ctx.effect(() => {
    const disposers = TOOLS.map((tool) => ctx.tools.register(tool))
    return () => {
      while (disposers.length > 0) {
        try {
          disposers.pop()?.()
        } catch {
          /* 继续卸载其余工具 */
        }
      }
    }
  }, 'qijian-tcm: tools')

  // 技能服务可选：TUI/精简 profile 没有 skills 时工具照常可用。
  ctx.inject(['skills'], (skillCtx) => {
    skillCtx.effect(() => {
      const content = fs.readFileSync(SKILL_FILE, 'utf8')
      return skillCtx.skills.register({
        name: 'tcm-consult',
        description:
          '用中医古籍条文回答中医问题、辨析症状、梳理辨证思路、查条文出处。用户说「某某证有哪些症状」「这句话出自哪本书」「帮我分析这个症状描述」「中医怎么治某某病」时使用；先调 tcm_kb_ask / tcm_kb_search 取真实条文，再逐条标注书名·卷·条，仅作文献整理，不给诊断与剂量。',
        content,
        source: 'bundled',
      })
    }, 'qijian-tcm: skill')
  })
}
