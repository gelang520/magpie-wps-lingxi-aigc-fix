// 账号级冷却只影响对话入口，避免额度耗尽/限流账号被连续真实请求。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WPSLingxiAuthPlugin, _internal } from '../index.mjs'

const EXHAUSTED = `wps_sid=${'Q' + 'a'.repeat(31)}`
const VALID = `wps_sid=${'V' + 'b'.repeat(31)}`
const SESSION = '/api/aioffice/v1/cowork/sessions'

async function withPlugin(run) {
  const plugin = await WPSLingxiAuthPlugin()
  const loader = await plugin.auth.loader(async () => ({ cookie: VALID }))
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET' })
    const path = new URL(url).pathname
    if (path === SESSION && init.method === 'POST') {
      return new Response(JSON.stringify({ result: 'PermissionDenied', message: '智点额度已用完' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    throw new Error(`unexpected request: ${url}`)
  }
  try {
    await run(loader, calls)
  } finally {
    globalThis.fetch = original
    _internal.clearAccountCooldowns()
  }
}

function body() {
  return JSON.stringify({
    model: 'deepseek-v4.1-flash-1214',
    messages: [{ role: 'user', content: 'hello' }],
  })
}

test('an exhausted account is short-cooled before another upstream session', async () => {
  await withPlugin(async (loader, calls) => {
    const first = await loader.fetch('https://mock/chat/completions', { body: body() })
    assert.equal(first.status, 429)
    const firstError = await first.json()
    assert.equal(firstError.error.code, 'quota_exhausted')
    assert.match(firstError.error.message, /额度已用完/)
    assert.equal(calls.length, 1)

    const second = await loader.fetch('https://mock/chat/completions', { body: body() })
    assert.equal(second.status, 429)
    const secondError = await second.json()
    assert.equal(secondError.error.code, 'quota_exhausted')
    assert.equal(calls.length, 1)
  })
})

test('cooldown helpers expose retry metadata and can be reset for tests', () => {
  _internal.clearAccountCooldowns()
  assert.equal(_internal.accountCooldown(EXHAUSTED), null)
  assert.equal(_internal.accountCooldown(''), null)
  assert.equal(Boolean(_internal.accountCooldown(EXHAUSTED)), false)
})

