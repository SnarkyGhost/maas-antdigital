// 实现级测试公共工具：fetch stub 与合成 fixtures（仅占位符/公开模型名，无真实凭据）
export const J = (status, body) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

export const F13 = {
  success: false,
  errorMsg: 'Forbidden',
  errorCode: 10002,
  errorDetail: '[AntCloudIamClientImpl] verifyUserSession failed, request=',
  data: null,
}

// 替换 globalThis.fetch 记录请求；routes: [needle, handler(rec, calls)]，先匹配先用。
export async function withFetch(routes, fn) {
  const calls = []
  const stub = async (input, init = {}) => {
    let url
    let headers
    if (typeof input === 'string' || input instanceof URL) {
      url = input instanceof URL ? input.href : input
      headers = new Headers(init.headers || {})
    } else if (input && typeof input.url === 'string') {
      url = input.url
      headers = input.headers instanceof Headers ? input.headers : new Headers(input.headers || {})
    } else {
      url = String(input)
      headers = new Headers(init.headers || {})
    }
    const rec = { url, method: String(init.method || 'GET').toUpperCase(), headers }
    calls.push(rec)
    for (const [needle, handler] of routes) {
      if (url.includes(needle)) return handler(rec, calls)
    }
    throw new Error('stub fetch: no route for ' + url)
  }
  const orig = globalThis.fetch
  globalThis.fetch = stub
  try {
    return await fn(calls)
  } finally {
    globalThis.fetch = orig
  }
}

export const okOverview = () => ({
  success: true,
  data: {
    totalCredit: 1000,
    totalRemainingCredit: 875,
    totalConsumedCredit: 125,
    monthlyConsumedCredit: 10,
    nearestExpireDays: 12,
    nearestExpirePackageName: 'Token Plan for Agent',
    activePackages: [
      { packageDisplayName: 'Token Plan for Agent', remainingCredit: 500, totalCredit: 1000, expireDays: 12 },
    ],
  },
})
