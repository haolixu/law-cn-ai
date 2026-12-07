import type { NextRequest } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { codeBlock, oneLine } from 'common-tags'
import GPT3Tokenizer from 'gpt3-tokenizer'
import { CreateChatCompletionRequest } from 'openai'
import { ApplicationError, UserError } from '@/lib/errors'

// OpenAIApi does currently not work in Vercel Edge Functions as it uses Axios under the hood.
export const config = {
  runtime: 'edge',
}

const openAiKey = process.env.OPENAI_KEY
const openAiBaseUrl = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(
  /\/+$/,
  ''
)
const embeddingKey = process.env.OPENAI_EMBEDDING_KEY || openAiKey
const embeddingBaseUrl = (
  process.env.OPENAI_EMBEDDING_BASE_URL || openAiBaseUrl
).replace(/\/+$/, '')
const embeddingModel = process.env.OPENAI_EMBEDDING_MODEL || 'text-embedding-ada-002'
// Chat model used to compose the final answer. Configurable per environment so a
// model that is retired by the provider can be swapped without a code change.
const chatModel = process.env.OPENAI_MODEL || 'gpt-4o-mini'
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY

export default async function handler(req: NextRequest) {
  try {
    if (!openAiKey) {
      throw new ApplicationError('Missing environment variable OPENAI_KEY')
    }

    if (!supabaseUrl) {
      throw new ApplicationError('Missing environment variable NEXT_PUBLIC_SUPABASE_URL')
    }

    if (!supabaseServiceKey) {
      throw new ApplicationError('Missing environment variable SUPABASE_SERVICE_ROLE_KEY')
    }

    const requestData = await req.json()

    if (!requestData) {
      throw new UserError('Missing request data')
    }

    const { query } = requestData

    if (!query) {
      throw new UserError('Missing query in request data')
    }

    const supabaseClient = createClient(supabaseUrl, supabaseServiceKey)

    const sanitizedQuery = query.trim()
    if (!embeddingKey) {
      throw new ApplicationError(
        'Missing environment variable OPENAI_EMBEDDING_KEY or OPENAI_KEY'
      )
    }

const tEmbedding = Date.now()
    let embeddingResponse: Response
    try {
      embeddingResponse = await fetch(`${embeddingBaseUrl}/embeddings`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${embeddingKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: embeddingModel,
          input: sanitizedQuery.replaceAll('\n', ' '),
        }),
        signal: AbortSignal.timeout(8000),
      })
    } catch (err) {
      const e = err as Error
      console.error(
        `[vector-search] embedding fetch failed after ${Date.now() - tEmbedding}ms: ${e.name} ${e.message}`
      )
      throw new ApplicationError('Embedding request failed', { name: e.name, message: e.message })
    }

    if (embeddingResponse.status !== 200) {
      throw new ApplicationError('Failed to create embedding for question', {
        status: embeddingResponse.status,
        statusText: embeddingResponse.statusText,
      })
    }

    const {
      data: [{ embedding }],
    } = await embeddingResponse.json()
    console.log(`[vector-search] embedding ${Date.now() - tEmbedding}ms dim=${embedding.length}`)

const tMatch = Date.now()
    const { error: matchError, data: pageSections } = await supabaseClient.rpc(
      'match_page_sections',
      {
        embedding,
        match_threshold: 0.78,
        match_count: 10,
        min_content_length: 50,
      }
    )

    if (matchError) {
      throw new ApplicationError('Failed to match page sections', matchError)
    }
    console.log(
      `[vector-search] match ${Date.now() - tMatch}ms sections=${pageSections?.length ?? 0}`
    )

    const tokenizer = new GPT3Tokenizer({ type: 'gpt3' })
    let tokenCount = 0
    let contextText = ''

    for (let i = 0; i < pageSections.length; i++) {
      const pageSection = pageSections[i]
      const content = pageSection.content
      const encoded = tokenizer.encode(content)
      tokenCount += encoded.text.length

      if (tokenCount >= 1500) {
        break
      }

      contextText += `${content.trim()}\n---\n`
    }

    const prompt = codeBlock`
      ${oneLine`
       Pretend you are GPT-4 model , Act an encyclopedia of Chinese law expertise. 
       I will present a legal situation for which you will provide advice and relevant legal provisions. 
       Please only provide advice related to this situation. Based on the specific sections from the documentation, 
       answer the question only using that information. Please be aware that if there are any updates to the legal provisions, 
       please reference the most current content. Your output must be in Chinese. If you are uncertain or the answer is not 
       explicitly written in the documentation, please respond with "I'm sorry, I cannot assist with this."
      `}

      Context sections:
      ${contextText}

      Question: """
      ${sanitizedQuery}
      """

      Answer:
    `

    const completionOptions: CreateChatCompletionRequest = {
      model: chatModel,
      messages: [{ role: "user", content: prompt }],
      max_tokens: 256,
      temperature: 0,
      stream: true,
    }

const tChat = Date.now()
    let response: Response
    try {
      response = await fetch(`${openAiBaseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${openAiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(completionOptions),
        signal: AbortSignal.timeout(12000),
      })
    } catch (err) {
      const e = err as Error
      console.error(
        `[vector-search] completion fetch failed after ${Date.now() - tChat}ms: ${e.name} ${e.message}`
      )
      throw new ApplicationError('Completion request failed', { name: e.name, message: e.message })
    }

    if (!response.ok) {
      const error = await response.json()
      throw new ApplicationError('Failed to generate completion', error)
    }
    console.log(`[vector-search] completion-head ${Date.now() - tChat}ms model=${chatModel}`)

    // Proxy the streamed SSE response from OpenAI
    return new Response(response.body, {
      headers: {
        'Content-Type': 'text/event-stream',
      },
    })
  } catch (err: unknown) {
    if (err instanceof UserError) {
      return new Response(
        JSON.stringify({
          error: err.message,
          data: err.data,
        }),
        {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        }
      )
    } else if (err instanceof ApplicationError) {
      // Print out application errors with their additional data
      console.error(`${err.message}: ${JSON.stringify(err.data)}`)
    } else {
      // Print out unexpected errors as is to help with debugging
      console.error(err)
    }

    // TODO: include more response info in debug environments
    return new Response(
      JSON.stringify({
        error: 'There was an error processing your request',
      }),
      {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      }
    )
  }
}
