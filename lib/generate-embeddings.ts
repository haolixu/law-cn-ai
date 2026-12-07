import { createClient } from '@supabase/supabase-js'
import { createHash } from 'crypto'
import dotenv from 'dotenv'
import { ObjectExpression } from 'estree'
import { readdir, readFile, stat } from 'fs/promises'
import GithubSlugger from 'github-slugger'
import { Content, Root } from 'mdast'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { mdxFromMarkdown, MdxjsEsm } from 'mdast-util-mdx'
import { toMarkdown } from 'mdast-util-to-markdown'
import { toString } from 'mdast-util-to-string'
import { mdxjs } from 'micromark-extension-mdxjs'
import 'openai'
import { Configuration, OpenAIApi } from 'openai'
import { basename, dirname, join } from 'path'
import { u } from 'unist-builder'
import { filter } from 'unist-util-filter'
import { inspect } from 'util'

dotenv.config()

const ignoredFiles = ['pages/404.mdx']

/**
 * Extracts ES literals from an `estree` `ObjectExpression`
 * into a plain JavaScript object.
 */
function getObjectFromExpression(node: ObjectExpression) {
  return node.properties.reduce<
    Record<string, string | number | bigint | true | RegExp | undefined>
  >((object, property) => {
    if (property.type !== 'Property') {
      return object
    }

    const key = (property.key.type === 'Identifier' && property.key.name) || undefined
    const value = (property.value.type === 'Literal' && property.value.value) || undefined

    if (!key) {
      return object
    }

    return {
      ...object,
      [key]: value,
    }
  }, {})
}

/**
 * Extracts the `meta` ESM export from the MDX file.
 *
 * This info is akin to frontmatter.
 */
function extractMetaExport(mdxTree: Root) {
  const metaExportNode = mdxTree.children.find((node): node is MdxjsEsm => {
    return (
      node.type === 'mdxjsEsm' &&
      node.data?.estree?.body[0]?.type === 'ExportNamedDeclaration' &&
      node.data.estree.body[0].declaration?.type === 'VariableDeclaration' &&
      node.data.estree.body[0].declaration.declarations[0]?.id.type === 'Identifier' &&
      node.data.estree.body[0].declaration.declarations[0].id.name === 'meta'
    )
  })

  if (!metaExportNode) {
    return undefined
  }

  const objectExpression =
    (metaExportNode.data?.estree?.body[0]?.type === 'ExportNamedDeclaration' &&
      metaExportNode.data.estree.body[0].declaration?.type === 'VariableDeclaration' &&
      metaExportNode.data.estree.body[0].declaration.declarations[0]?.id.type === 'Identifier' &&
      metaExportNode.data.estree.body[0].declaration.declarations[0].id.name === 'meta' &&
      metaExportNode.data.estree.body[0].declaration.declarations[0].init?.type ===
        'ObjectExpression' &&
      metaExportNode.data.estree.body[0].declaration.declarations[0].init) ||
    undefined

  if (!objectExpression) {
    return undefined
  }

  return getObjectFromExpression(objectExpression)
}

/**
 * Splits a `mdast` tree into multiple trees based on
 * a predicate function. Will include the splitting node
 * at the beginning of each tree.
 *
 * Useful to split a markdown file into smaller sections.
 */
function splitTreeBy(tree: Root, predicate: (node: Content) => boolean) {
  return tree.children.reduce<Root[]>((trees, node) => {
    const [lastTree] = trees.slice(-1)

    if (!lastTree || predicate(node)) {
      const tree: Root = u('root', [node])
      return trees.concat(tree)
    }

    lastTree.children.push(node)
    return trees
  }, [])
}

type Meta = ReturnType<typeof extractMetaExport>

type Section = {
  content: string
  heading?: string
  slug?: string
}

type ProcessedMdx = {
  checksum: string
  meta: Meta
  sections: Section[]
}

/**
 * Processes MDX content for search indexing.
 * It extracts metadata, strips it of all JSX,
 * and splits it into sub-sections based on criteria.
 */
function processMdxForSearch(content: string): ProcessedMdx {
  // Windows 检出是 CRLF、Linux 构建机是 LF，同一篇文档会算出两个 checksum，
  // 结果云端每次构建都把整库判成「内容变了」。哈希只对归一化后的文本负责。
  const checksum = createHash('sha256').update(content.replace(/\r\n/g, '\n')).digest('base64')

  const mdxTree = fromMarkdown(content, {
    extensions: [mdxjs()],
    mdastExtensions: [mdxFromMarkdown()],
  })

  const meta = extractMetaExport(mdxTree)

  // Remove all MDX elements from markdown
  const mdTree = filter(
    mdxTree,
    (node) =>
      ![
        'mdxjsEsm',
        'mdxJsxFlowElement',
        'mdxJsxTextElement',
        'mdxFlowExpression',
        'mdxTextExpression',
      ].includes(node.type)
  )

  if (!mdTree) {
    return {
      checksum,
      meta,
      sections: [],
    }
  }

  const sectionTrees = splitTreeBy(mdTree, (node) => node.type === 'heading')

  const slugger = new GithubSlugger()

  const sections = sectionTrees.map((tree) => {
    const [firstNode] = tree.children

    const heading = firstNode.type === 'heading' ? toString(firstNode) : undefined
    const slug = heading ? slugger.slug(heading) : undefined

    return {
      content: toMarkdown(tree),
      heading,
      slug,
    }
  })

  return {
    checksum,
    meta,
    sections,
  }
}

type WalkEntry = {
  path: string
  parentPath?: string
}

async function walk(dir: string, parentPath?: string): Promise<WalkEntry[]> {
  const immediateFiles = await readdir(dir)

  const recursiveFiles = await Promise.all(
    immediateFiles.map(async (file) => {
      const path = join(dir, file)
      const stats = await stat(path)
      if (stats.isDirectory()) {
        // Keep track of document hierarchy (if this dir has corresponding doc file)
        const docPath = `${basename(path)}.mdx`

        return walk(
          path,
          immediateFiles.includes(docPath) ? join(dirname(path), docPath) : parentPath
        )
      } else if (stats.isFile()) {
        return [
          {
            path: path,
            parentPath,
          },
        ]
      } else {
        return []
      }
    })
  )

  const flattenedFiles = recursiveFiles.reduce(
    (all, folderContents) => all.concat(folderContents),
    []
  )

  // Windows 下 join() 产生反斜杠路径，而库里存的是 /docs/... 形式。
  // 不统一的话每页都会被当成新页面重复插入，所以这里强制归一化为正斜杠。
  return flattenedFiles
    .map((entry) => ({
      path: entry.path.replace(/\\/g, '/'),
      parentPath: entry.parentPath ? entry.parentPath.replace(/\\/g, '/') : entry.parentPath,
    }))
    .sort((a, b) => a.path.localeCompare(b.path))
}

abstract class BaseEmbeddingSource {
  checksum?: string
  meta?: Meta
  sections?: Section[]

  constructor(public source: string, public path: string, public parentPath?: string) {}

  abstract load(): Promise<{
    checksum: string
    meta?: Meta
    sections: Section[]
  }>
}

class MarkdownEmbeddingSource extends BaseEmbeddingSource {
  type: 'markdown' = 'markdown'

  constructor(source: string, public filePath: string, public parentFilePath?: string) {
    const path = filePath.replace(/^pages/, '').replace(/\.mdx?$/, '')
    const parentPath = parentFilePath?.replace(/^pages/, '').replace(/\.mdx?$/, '')

    super(source, path, parentPath)
  }

  async load() {
    const contents = await readFile(this.filePath, 'utf8')

    const { checksum, meta, sections } = processMdxForSearch(contents)

    this.checksum = checksum
    this.meta = meta
    this.sections = sections

    return {
      checksum,
      meta,
      sections,
    }
  }
}

type EmbeddingSource = MarkdownEmbeddingSource

async function generateEmbeddings() {
  // 构建期默认会写库。设 SKIP_EMBEDDINGS=1 时整段跳过：部署只做 next build，
  // 一个 embedding 请求都不发（本地已索引的部分照旧可查）。
  if (process.env.SKIP_EMBEDDINGS === '1') {
    console.log('SKIP_EMBEDDINGS=1, skipping embedding generation')
    return
  }

  // TODO: use better CLI lib like yargs
  const args = process.argv.slice(2)
  const shouldRefresh = args.includes('--refresh')
  const embeddingKey = process.env.OPENAI_EMBEDDING_KEY || process.env.OPENAI_KEY
  const embeddingBaseUrl = (
    process.env.OPENAI_EMBEDDING_BASE_URL ||
    process.env.OPENAI_BASE_URL ||
    'https://api.openai.com/v1'
  ).replace(/\/+$/, '')
  const embeddingModel = process.env.OPENAI_EMBEDDING_MODEL || 'text-embedding-ada-002'

  if (
    !process.env.NEXT_PUBLIC_SUPABASE_URL ||
    !process.env.SUPABASE_SERVICE_ROLE_KEY ||
    !embeddingKey
  ) {
    return console.log(
      'Environment variables NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, and OPENAI_EMBEDDING_KEY (or OPENAI_KEY) are required: skipping embeddings generation'
    )
  }

  const configuration = new Configuration({
    apiKey: embeddingKey,
    basePath: embeddingBaseUrl,
  })
  const openai = new OpenAIApi(configuration)

  const supabaseClient = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    }
  )

  const embeddingSources: EmbeddingSource[] = [
    ...(await walk('pages'))
      .filter(({ path }) => /\.mdx?$/.test(path))
      .filter(({ path }) => !ignoredFiles.includes(path))
      .map((entry) => new MarkdownEmbeddingSource('guide', entry.path)),
  ]

console.log(`Discovered ${embeddingSources.length} pages`)

  const totalCount = embeddingSources.length
  let failureCount = 0

  if (!shouldRefresh) {
    console.log('Checking which pages are new or have changed')
  } else {
    console.log('Refresh flag set, re-generating all pages')
  }

  async function processOne(embeddingSource: EmbeddingSource) {
    const { type, source, path, parentPath } = embeddingSource

    try {
      const { checksum, meta, sections } = await embeddingSource.load()

      // Check for existing page in DB and compare checksums
      const { error: fetchPageError, data: existingPage } = await supabaseClient
        .from('nods_page')
        .select('id, path, checksum, parentPage:parent_page_id(id, path)')
        .filter('path', 'eq', path)
        .limit(1)
        .maybeSingle()

      if (fetchPageError) {
        throw fetchPageError
      }

      type Singular<T> = T extends any[] ? undefined : T

      // We use checksum to determine if this page & its sections need to be regenerated
      if (!shouldRefresh && existingPage?.checksum === checksum) {
const existingParentPage = (
          Array.isArray(existingPage?.parentPage)
            ? existingPage.parentPage[0]
            : existingPage?.parentPage
        ) as { id: number; path: string } | undefined

        // If parent page changed, update it
        if (existingParentPage?.path !== parentPath) {
          console.log(`[${path}] Parent page has changed. Updating to '${parentPath}'...`)
          const { error: fetchParentPageError, data: parentPage } = await supabaseClient
            .from('nods_page')
            .select()
            .filter('path', 'eq', parentPath)
            .limit(1)
            .maybeSingle()

          if (fetchParentPageError) {
            throw fetchParentPageError
          }

const { error: updatePageError } = await supabaseClient
            .from('nods_page')
            .update({ parent_page_id: parentPage?.id })
            .filter('id', 'eq', existingPage.id)

          if (updatePageError) {
            throw updatePageError
          }
        }
        return
      }

// NOTE: the old page sections are deleted only after every new embedding
      // for this page has been computed successfully (see step 2 below). A failed
      // embedding request can therefore no longer wipe vectors that are already
      // stored in the database.

      const { error: fetchParentPageError, data: parentPage } = await supabaseClient
        .from('nods_page')
        .select()
        .filter('path', 'eq', parentPath)
        .limit(1)
        .maybeSingle()

      if (fetchParentPageError) {
        throw fetchParentPageError
      }

// Create/update page record. For an existing page the checksum is left
      // untouched until the new sections are stored, so a failed run keeps the
      // page marked as "already indexed" instead of "needs regeneration".
      let page: { id: number }

      if (existingPage) {
        const { error: updatePageError, data: updatedPage } = await supabaseClient
          .from('nods_page')
          .update({ path, type, source, meta, parent_page_id: parentPage?.id })
          .filter('id', 'eq', existingPage.id)
          .select()
          .limit(1)
          .single()

        if (updatePageError) {
          throw updatePageError
        }

        page = updatedPage as { id: number }
      } else {
        const { error: upsertPageError, data: createdPage } = await supabaseClient
          .from('nods_page')
          .upsert(
            {
              checksum: null,
              path,
              type,
              source,
              meta,
              parent_page_id: parentPage?.id,
            },
            { onConflict: 'path' }
          )
          .select()
          .limit(1)
          .single()

        if (upsertPageError) {
          throw upsertPageError
        }

        page = createdPage as { id: number }
      }

// 1) Compute every embedding for this page first. Nothing is written to the
      //    database yet, so a 4xx from the embedding provider cannot destroy the
      //    vectors that are already stored for this page.
      const embeddedSections: {
        slug?: string
        heading?: string
        content: string
        token_count: number
        embedding: number[]
      }[] = []

      console.log(`[${path}] Generating ${sections.length} section embeddings`)

      // 一次请求可带多条 input（实测 bge-m3 支持 8 条/批，670ms），
      // 把逐条往返压到一个量级以下。
      const batchSize = Math.max(1, Number(process.env.EMBEDDINGS_BATCH || 8))

      for (let start = 0; start < sections.length; start += batchSize) {
        const chunk = sections.slice(start, start + batchSize)
        // OpenAI recommends replacing newlines with spaces for best results (specific to embeddings)
        const inputs = chunk.map(({ content }) => content.replace(/\n/g, ' '))

        const embeddingResponse = await openai.createEmbedding({
          model: embeddingModel,
          input: inputs,
        })

        if (embeddingResponse.status !== 200) {
          throw new Error(
            `Embedding request failed with status ${embeddingResponse.status}: ${inspect(
              embeddingResponse.data,
              false,
              2
            )}`
          )
        }

        const rows = embeddingResponse.data.data
        const perSectionTokens = Math.round(
          (embeddingResponse.data.usage.total_tokens || 0) / chunk.length
        )

        chunk.forEach(({ slug, heading, content }, i) => {
          embeddedSections.push({
            slug,
            heading,
            content,
            token_count: perSectionTokens,
            embedding: rows[i].embedding,
          })
        })
      }

      // 2) Every embedding is ready: only now replace the stored sections.
      if (existingPage) {
        if (!shouldRefresh) {
          console.log(
            `[${path}] Docs have changed, replacing old page sections (${sections.length} new)`
          )
        } else {
          console.log(
            `[${path}] Refresh flag set, replacing old page sections (${sections.length} new)`
          )
        }

        const { error: deletePageSectionError } = await supabaseClient
          .from('nods_page_section')
          .delete()
          .filter('page_id', 'eq', existingPage.id)

        if (deletePageSectionError) {
          throw deletePageSectionError
        }
      }

      console.log(`[${path}] Adding ${sections.length} page sections (with embeddings)`)
      if (embeddedSections.length > 0) {
        // 一次插入该页全部 section，省掉 N-1 次往返
        const { error: insertPageSectionError } = await supabaseClient
          .from('nods_page_section')
          .insert(embeddedSections.map((section) => ({ page_id: page.id, ...section })))

        if (insertPageSectionError) {
          throw insertPageSectionError
        }
      }

      // Set page checksum so that we know this page was stored successfully
      const { error: updatePageError } = await supabaseClient
        .from('nods_page')
        .update({ checksum })
        .filter('id', 'eq', page.id)

      if (updatePageError) {
        throw updatePageError
      }
} catch (err) {
      // Keep this log line short: printing the whole error object (axios config + headers)
      // blows past Vercel's 4 MB build log limit and hides the real cause.
      console.error(
        `Page '${path}' failed to store properly (database left untouched, will retry next run): ${
          err instanceof Error ? err.message : String(err)
        }`
      )
      failureCount += 1
    }
  }

  // 页面级并发：每个页面独立（不同 page_id），索引游标保证不重复处理。
  const concurrency = Math.max(1, Number(process.env.EMBEDDINGS_CONCURRENCY || 4))
  let cursor = 0
  console.log(`Processing ${embeddingSources.length} pages with concurrency ${concurrency}`)

  await Promise.all(
    Array.from({ length: Math.min(concurrency, embeddingSources.length) }, async () => {
      while (cursor < embeddingSources.length) {
        const nextSource = embeddingSources[cursor]
        cursor += 1
        await processOne(nextSource)
      }
    })
  )

  console.log(
    `Embedding generation complete (${totalCount - failureCount}/${totalCount} pages stored, ${failureCount} failed)`
  )
}

async function main() {
  await generateEmbeddings()
}

main().catch((err) =>
  console.error('Embedding generation aborted:', err instanceof Error ? err.message : String(err))
)
