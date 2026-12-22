interface ChatMessage {
  role: string
  content: string
}

interface ChatRequest {
  model: string
  messages: ChatMessage[]
  stream: boolean
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
}

const JSON_HEADERS = {
  'Content-Type': 'application/json',
  ...CORS_HEADERS,
}

export async function onRequestOptions() {
  return new Response(null, {
    status: 204,
    headers: CORS_HEADERS,
  })
}

export async function onRequestPost(context: {
  request: Request
  env: {
    SILICONFLOW_API_KEY: string
  }
}) {
  try {
    let body: ChatRequest
    try {
      body = await context.request.json() as ChatRequest
    } catch (e: any) {
      return new Response(
        JSON.stringify({ error: `请求体解析失败: ${e.message}` }),
        { status: 400, headers: JSON_HEADERS }
      )
    }

    const apiKey = context.env.SILICONFLOW_API_KEY

    if (!apiKey) {
      return new Response(
        JSON.stringify({ error: 'API Key 未配置：环境变量 SILICONFLOW_API_KEY 为空，请在 Cloudflare Pages 设置中添加 Secret' }),
        { status: 500, headers: JSON_HEADERS }
      )
    }

    if (apiKey === 'your-api-key-here') {
      return new Response(
        JSON.stringify({ error: 'API Key 未配置：当前值为默认占位符 your-api-key-here，请设置真实的 API Key' }),
        { status: 500, headers: JSON_HEADERS }
      )
    }

    const apiUrl = 'https://api.siliconflow.cn/v1/chat/completions'
    const MAX_RETRIES = 2
    // 付费模型 429 时自动降级到这个免费模型
    const FREE_FALLBACK_MODEL = 'Qwen/Qwen2.5-7B-Instruct'

    // 免费模型列表（限流独立，不与付费模型共享额度）
    const FREE_MODELS = [
      'Qwen/Qwen2.5-7B-Instruct',
      'Qwen/Qwen3-8B',
      'Qwen/Qwen3.5-4B',
      'THUDM/glm-4-9b-0414',
      'THUDM/glm-z1-9b-0414',
    ]

    const isFreeModel = (modelId: string) => FREE_MODELS.includes(modelId)

    async function tryFetchWithModel(modelId: string, maxAttempts: number): Promise<{ response: Response; wasRateLimited: boolean }> {
      const requestBody = { ...body, model: modelId }
      let lastResponse!: Response

      for (let attempt = 0; attempt <= maxAttempts; attempt++) {
        try {
          lastResponse = await fetch(apiUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${apiKey}`,
            },
            body: JSON.stringify(requestBody),
          })
        } catch (e) {
          if (attempt < maxAttempts) {
            await new Promise(resolve => setTimeout(resolve, Math.pow(2, attempt) * 1000))
            continue
          }
          throw e
        }

        // 429 -> 退避重试
        if (lastResponse.status === 429 && attempt < maxAttempts) {
          let retryAfter = 0
          const retryHeader = lastResponse.headers.get('retry-after')
          if (retryHeader) retryAfter = parseInt(retryHeader, 10) * 1000
          const waitMs = retryAfter > 0 ? retryAfter : Math.pow(2, attempt) * 2000
          await new Promise(resolve => setTimeout(resolve, waitMs))
          continue
        }

        return { response: lastResponse, wasRateLimited: lastResponse.status === 429 }
      }

      return { response: lastResponse, wasRateLimited: lastResponse.status === 429 }
    }

    // 第一次尝试：用户选的模型
    let result = await tryFetchWithModel(body.model, MAX_RETRIES)

    // 付费模型 429 + 还没降级过 -> 自动用免费模型再试一次
    if (result.wasRateLimited && !isFreeModel(body.model)) {
      const fallbackResult = await tryFetchWithModel(FREE_FALLBACK_MODEL, 1)
      if (fallbackResult.response.ok) {
        result = fallbackResult
      } else {
        result = fallbackResult // 免费也不行，返回错误
      }
    }

    const siliconflowResponse = result.response

    // 最终失败
    if (!siliconflowResponse.ok) {
      let errorText = ''
      try {
        errorText = await siliconflowResponse.text()
      } catch {
        errorText = '(无法读取错误响应体)'
      }

      let errorMessage = `硅基流动 API 错误 (${siliconflowResponse.status})`

      if (siliconflowResponse.status === 401) {
        errorMessage += '：API Key 无效或已过期，请检查 SILICONFLOW_API_KEY 是否正确'
      } else if (siliconflowResponse.status === 403) {
        errorMessage += '：模型已下线或被禁用，请切换其他模型'
      } else if (siliconflowResponse.status === 404) {
        errorMessage += '：模型不存在或 API 地址错误，请检查模型名称是否正确'
      } else if (siliconflowResponse.status === 429) {
        errorMessage += '：请求频率超限（已重试并降级免费模型），请稍后再试'
      } else if (siliconflowResponse.status >= 500) {
        errorMessage += '：硅基流动服务器错误'
      }

      return new Response(
        JSON.stringify({ error: `${errorMessage}。详情: ${errorText}` }),
        { status: siliconflowResponse.status, headers: JSON_HEADERS }
      )
    }

    const contentType = siliconflowResponse.headers.get('content-type') || ''

    const headers = new Headers()
    headers.set('Content-Type', contentType)
    headers.set('Cache-Control', 'no-cache')
    headers.set('Connection', 'keep-alive')
    headers.set('Access-Control-Allow-Origin', '*')
    headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS')
    headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization')

    return new Response(siliconflowResponse.body, {
      status: siliconflowResponse.status,
      headers,
    })
  } catch (error: any) {
    return new Response(
      JSON.stringify({ error: `服务器内部错误: ${error.message}` }),
      { status: 500, headers: JSON_HEADERS }
    )
  }
}
