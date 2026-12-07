import type { NextRequest } from 'next/server'

export const config = {
  runtime: 'edge',
}

// 临时诊断：从 Vercel 运行环境探测各上游是否可达。
// 只要拿到 HTTP 状态码（哪怕是 401/403/405）就说明网络通；
// 超时或连接错误才是被拦。确认后删除本文件。
const targets: [string, string][] = [
  ['modelverse', 'https://api.modelverse.cn/v1/models'],
  ['jina', 'https://api.jina.ai/v1/embeddings'],
  ['cohere', 'https://api.cohere.com/v2/embed'],
  ['openrouter', 'https://openrouter.ai/api/v1/models'],
  ['openai', 'https://api.openai.com/v1/models'],
  ['siliconflow', 'https://api.siliconflow.cn/v1/models'],
]

export default async function handler(_req: NextRequest) {
  const results = await Promise.all(
    targets.map(async ([name, url]) => {
      const started = Date.now()
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(5000) })
        return { name, status: res.status, ms: Date.now() - started }
      } catch (err) {
        const e = err as Error
        return { name, error: `${e.name}: ${e.message}`, ms: Date.now() - started }
      }
    })
  )

  return new Response(JSON.stringify(results, null, 2), {
    headers: { 'Content-Type': 'application/json' },
  })
}