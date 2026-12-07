/**
 * 一次性工具：按「行尾归一化」算法回填 nods_page.checksum。
 *
 * 背景：Windows 工作区里的 .mdx 是 CRLF，Vercel（Linux）检出的是 LF，
 * 旧算法直接对原始字节做 sha256，于是同一篇文档在本地和云端算出两个
 * checksum，云端每次构建都把整库判成「内容变了」并全量重算。
 *
 * 这个脚本只做两件事：读本地文件算归一化后的哈希、update 已有向量页的
 * checksum。不调用 embedding 接口，不删除、不插入任何 section。
 * 没有 section 的页面一律跳过，留给构建期真正补齐，避免被锁死在空状态。
 */
import { createHash } from 'crypto'
import { readFile, readdir, stat } from 'fs/promises'
import { join } from 'path'
import { createClient } from '@supabase/supabase-js'

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error('[中止] 缺少 NEXT_PUBLIC_SUPABASE_URL 或 SUPABASE_SERVICE_ROLE_KEY')
  process.exit(1)
}

const client = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
})

const checksumOf = (content: string) =>
  createHash('sha256').update(content.replace(/\r\n/g, '\n')).digest('base64')

async function walk(dir: string): Promise<{ path: string; filePath: string }[]> {
  const out: { path: string; filePath: string }[] = []
  for (const name of await readdir(dir)) {
    const full = join(dir, name)
    const stats = await stat(full)
    if (stats.isDirectory()) {
      out.push(...(await walk(full)))
    } else if (/\.mdx?$/.test(name)) {
      const path = full.replace(/^pages/, '').replace(/\.mdx?$/, '').replace(/\\/g, '/')
      out.push({ path, filePath: full })
    }
  }
  return out
}

async function fetchAll<T>(table: string, columns: string): Promise<T[]> {
  const rows: T[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await client.from(table).select(columns).range(from, from + 999)
    if (error) throw error
    if (!data?.length) break
    rows.push(...(data as T[]))
    if (data.length < 1000) break
  }
  return rows
}

async function main() {
  const files = await walk('pages')
  console.log(`本地文档      : ${files.length} 篇`)

  const pages = await fetchAll<{ id: number; path: string }>('nods_page', 'id, path')
  console.log(`库内页面      : ${pages.length} 条`)

  const sections = await fetchAll<{ page_id: number }>('nods_page_section', 'page_id')
  const withSections = new Set(sections.map((s) => s.page_id))
  console.log(`已有向量页面  : ${withSections.size} 条（只回填这些）`)

  const pageByPath = new Map(pages.map((p) => [p.path, p]))

  let updated = 0
  let same = 0
  let noRow = 0
  let noSection = 0
  let unreadable = 0

  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]
    const page = pageByPath.get(file.path)
    if (!page) {
      noRow += 1
      continue
    }
    if (!withSections.has(page.id)) {
      noSection += 1
      continue
    }
    let content: string
    try {
      content = await readFile(file.filePath, 'utf8')
    } catch {
      unreadable += 1
      continue
    }
    const checksum = checksumOf(content)
    const { error } = await client.from('nods_page').update({ checksum }).eq('id', page.id)
    if (error) throw error
    updated += 1
    if (updated % 200 === 0) console.log(`  已回填 ${updated} 页…`)
  }

  console.log('')
  console.log(`回填完成      : ${updated} 页已写入 checksum`)
  console.log(`跳过·无向量页 : ${noSection} 页（留给构建期补齐）`)
  console.log(`跳过·库无此页 : ${noRow} 页`)
  if (same) console.log(`跳过·哈希相同 : ${same} 页`)
  if (unreadable) console.log(`读取失败      : ${unreadable} 页`)
}

main().catch((err) => {
  console.error('[失败]', err?.message || err)
  process.exit(1)
})