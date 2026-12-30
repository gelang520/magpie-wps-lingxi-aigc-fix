// Issue #9: public hooks with mocked upstream; no real account/network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WPSLingxiAuthPlugin } from '../index.mjs'

const auth = { cookie: 'wps_sid=SID' + 'a'.repeat(29) }
const snapshotIds = [
  'deepseek-v4.1-flash-1214', 'deepseek-v4-pro-0813', 'qwen3.8_flash', 'qwen4_max',
  'mimo-v2.6-pro', 'GLM-5.4', 'GLM-5.3-Flash', 'GLM-5.3', 'minimax_m4',
  'doubao-seed-2-2-turbo-261215', 'coze-2-2-turbo-261215', 'kimi-k3.2-flash',
  'kimi-k3.1-pro', 'hy4', 'hy4-flash',
]
const plans = [{ key: 'plan_pro' }, { key: 'plan_max' }, { key: 'future_mode' }]

async function withFetch(handler, run) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ path: new URL(url).pathname, init })
    return handler(url, init)
  }
  try { await run(calls) } finally { globalThis.fetch = original }
}

test('live catalog exposes only valid data.models and preserves metadata', async () => {
  const plugin = await WPSLingxiAuthPlugin()
  await withFetch(() => Response.json({ data: {
    plans,
    models: [
      { key: 'kimi-k3', name: 'Kimi-K3', multiplier: '1.60x', max_context_tokens: 123456, reasoning_efforts: ['low', 'high'] },
      { key: 'new-real-model', name: 'New model' },
      null, {}, { key: '' }, { key: ' ' }, { key: 42 },
      ...['auto', 'plan_pro', 'plan_max'].map(key => ({ key })),
    ],
  } }), async calls => {
    const models = await plugin.provider.models({}, { auth })
    assert.deepEqual(Object.keys(models), ['kimi-k3', 'new-real-model'])
    assert.equal(models['kimi-k3'].name, 'Kimi-K3')
    assert.equal(models['kimi-k3'].rate, 1.6)
    assert.equal(models['kimi-k3'].limit.context, 123456)
    assert.deepEqual(Object.keys(models['kimi-k3'].variants), ['low', 'high'])
    assert.deepEqual(calls.map(c => c.path), ['/api/aioffice/v1/sessions/plans'])
  })
})

for (const [label, response] of [
  ['plans only', () => Response.json({ data: { plans } })],
  ['empty models', () => Response.json({ data: { plans, models: [] } })],
  ['malformed models', () => Response.json({ data: { models: {} } })],
  ['invalid model entries', () => Response.json({ data: { models: [null, {}, { key: 'plan_pro' }] } })],
  ['HTTP failure', () => new Response('', { status: 503 })],
  ['network failure', () => { throw new Error('offline') }],
  ['invalid JSON', () => new Response('{')],
]) {
  test(`safe snapshot fallback: ${label}`, async () => {
    const plugin = await WPSLingxiAuthPlugin()
    await withFetch(response, async () => {
      assert.deepEqual(Object.keys(await plugin.provider.models({}, { auth })), snapshotIds)
    })
  })
}

test('unauthenticated catalog and config use safe defaults; old invalid rows are removed', async () => {
  const plugin = await WPSLingxiAuthPlugin()
  await withFetch(() => { throw new Error('unexpected network') }, async calls => {
    assert.deepEqual(Object.keys(await plugin.provider.models({})), snapshotIds)
    const config = { provider: { 'wps-lingxi': { models: {
      auto: {}, plan_pro: {}, plan_max: {},
      'kimi-k3.2-flash': { name: 'Custom Kimi' }, custom: { name: 'User model' },
    } } } }
    await plugin.config(config)
    const models = config.provider['wps-lingxi'].models
    assert.deepEqual(Object.keys(models), [...snapshotIds, 'custom'])
    assert.equal(models['kimi-k3.2-flash'].name, 'Custom Kimi')
    assert.equal(models.custom.name, 'User model')
    assert.equal(calls.length, 0)
  })
})

for (const id of ['auto', 'plan_pro', 'plan_max']) {
  for (const prefix of ['', 'wps-lingxi/', 'lingxi-', 'lingxi/']) {
    for (const stream of [false, true]) {
      test(`chat rejects ${prefix}${id}, stream=${stream}, before any upstream call`, async () => {
        const plugin = await WPSLingxiAuthPlugin()
        const loader = await plugin.auth.loader(async () => auth)
        await withFetch(() => { throw new Error('must not contact upstream') }, async calls => {
          const res = await loader.fetch('https://mock/chat/completions', {
            body: JSON.stringify({ model: prefix + id, stream, messages: [{ role: 'user', content: 'hello' }] }),
          })
          assert.equal(res.status, 404)
          assert.equal((await res.json()).error.code, 'model_not_found')
          assert.equal(calls.length, 0, 'no sessions, credits/runs or agent-runtime requests')
        })
      })
    }
  }
}

test('a real model completes chat through the desktop agent-runtime plane by default', async () => {
  const plugin = await WPSLingxiAuthPlugin()
  const loader = await plugin.auth.loader(async () => ({ cookie: auth.cookie }))
  await withFetch((url, init) => {
    const path = new URL(url).pathname
    if (path === '/api/aioffice/v1/cowork/sessions') {
      assert.equal(JSON.parse(init.body).session_type, 'cowork_client')
      assert.equal(init.headers['X-Client-Type'], 'lingxi_claw')
      return Response.json({ code: 'Success', data: { session_id: 'models-agent-session' } })
    }
    if (path === '/api/public/v1/credits/runs') {
      const body = JSON.parse(init.body)
      assert.equal(body.model_id, 'kimi-k3.2-flash')
      assert.equal(body.agent_input.expect_model, 'kimi-k3.2-flash')
      return Response.json({ code: 'Success', data: { run_id: 'models-agent-run', group_id: 'models-agent-group' } })
    }
    if (path === '/api/public/v1/agent-runtime/chat/completions') {
      return new Response(
        'data: {"code":"Success","choices":[{"index":0,"text":"ok","finish_reason":"stop"}]}\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      )
    }
    throw new Error(`unexpected request: ${url}`)
  }, async calls => {
    const res = await loader.fetch('https://mock/chat/completions', {
      body: JSON.stringify({ model: 'wps-lingxi/kimi-k3.2-flash', stream: false, messages: [{ role: 'user', content: 'hello' }] }),
    })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).choices[0].message.content, 'ok')
    assert.deepEqual(calls.map(c => c.path), [
      '/api/aioffice/v1/cowork/sessions',
      '/api/public/v1/credits/runs',
      '/api/public/v1/agent-runtime/chat/completions',
    ])
    assert.equal(calls.filter(c => c.path.startsWith('/api/aigc/v3/')).length, 0, '默认不该碰网页 aigc')
    assert.equal(calls.some(c => c.init.method === 'DELETE'), false, '桌面通路不建群、不删会话')
  })
})
