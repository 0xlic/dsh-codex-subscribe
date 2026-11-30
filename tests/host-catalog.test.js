import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { zstdDecompressSync } from 'node:zlib'
import { apply } from '../src/index.js'
import { Accounts, SCOPE } from '../src/accounts.js'
import { credentialKey, credentialKeyId, credentialKeyScope } from '@deepseek-ai/dsh-credentials'

const fastDomain = 'codex_subscribe_fast'
const model = 'gpt-future-new', otherModel = 'gpt-future-other', standardModel = 'gpt-future-standard'
const catalogRow = (slug, fast = true) => ({ slug, display_name: 'Future', visibility: 'list',
  additional_speed_tiers: fast ? ['fast'] : [], input_modalities: ['text'], context_window: 600000,
  supported_reasoning_levels: [{ effort: 'medium' }] })

// Exercise the shipped Host wiring with real pi-ai OAuth resolution, but only
// synthetic grants and a local fetch stub. No real account or model request.
async function fixture(t, { models = [catalogRow(model)], accountIds = ['synthetic-account'] } = {}) {
  const records = new Map(), domains = new Map(), definitions = new Map(), openDomains = new Set()
  const accessFor = accountId => `test.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: accountId } })).toString('base64url')}.test`
  const credentials = {
    listRecords: async () => [...records.keys()].map(key => ({ key, kind: 'grant' })),
    readRecord: async key => structuredClone(records.get(key)),
    modifyRecord: async (key, update) => {
      const next = await update(structuredClone(records.get(key)))
      if (next !== undefined) records.set(key, structuredClone(next))
      return structuredClone(records.get(key))
    },
    deleteRecord: async key => { records.delete(key) },
  }
  const accounts = new Accounts(credentials, id => credentialKey(SCOPE, id), key => credentialKeyScope(key) === SCOPE ? credentialKeyId(key) : undefined)
  const [id] = await Promise.all(accountIds.map((accountId, index) => accounts.add(`test-${index}`, {
    type: 'oauth', access: accessFor(accountId), refresh: 'synthetic-refresh', accountId, expires: Date.now() + 3600000,
  })))
  const providers = new Map((await accounts.list()).map(row => [row.suffix, row.provider]))
  let requests = 0
  const tiers = []
  const previousFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = previousFetch })
  globalThis.fetch = async (url, options) => {
    if (new URL(url).pathname.endsWith('/codex/responses')) {
      const body = new Headers(options.headers).get('content-encoding') === 'zstd' ? zstdDecompressSync(options.body) : options.body
      tiers.push(JSON.parse(body).service_tier)
      const done = { type: 'response.completed', response: { status: 'completed', id: 'resp_test', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }
      const item = { id: 'msg_test', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Reply', annotations: [] }] }
      const events = [
        { type: 'response.output_item.added', output_index: 0, item },
        { type: 'response.output_text.delta', output_index: 0, delta: 'Reply' },
        { type: 'response.output_item.done', output_index: 0, item }, done,
      ]
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } })
    }
    requests++
    assert.equal(new URL(url).pathname, '/backend-api/codex/models')
    const accountId = options.headers['chatgpt-account-id']
    assert.ok(accountIds.includes(accountId))
    assert.equal(options.headers.Authorization, `Bearer ${accessFor(accountId)}`)
    return Response.json({ models }, { headers: { etag: 'test-etag' } })
  }
  async function mount() {
    const adapters = new Map(), effects = [], agents = new Map(), listeners = new Map()
    let route, tool, updates = 0
    async function dispose() {
      while (effects.length) await effects.pop()?.()
    }
    t.after(dispose)
    await apply({
      credentials,
      get: name => name === 'agents' ? agents : undefined,
      on(event, handler) { listeners.set(event, handler); return () => listeners.delete(event) },
      storageDomain: { async open(definition) {
        const { name, global } = definition
        assert.equal(openDomains.has(name), false, `domain already opened: ${name}`)
        definitions.set(name, definition)
        openDomains.add(name)
        let value = global.schema.parse(structuredClone(domains.get(name) ?? global.initial))
        return {
          global: { get: () => structuredClone(value), async set(next) {
            value = global.schema.parse(next)
            domains.set(name, structuredClone(value))
          } },
          async close() { openDomains.delete(name) },
        }
      } },
      llm: { registerAdapter([provider], adapter) {
        adapters.set(provider, adapter)
        return Object.assign(() => adapters.delete(provider), { replace() { updates++ } })
      } },
      connection: { fetch: { register(value) { route = value; return () => {} } } },
      tools: { register(value) { tool = value; return () => {} } },
      effect(fn) { effects.push(fn()) },
    })
    async function rpc(payload) {
      const reply = await route.fetch(new Request('http://dsh.internal/api/codex-subscribe/manage', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: 'codex-subscribe/manage', payload }) }))
      return (await reply.json()).result
    }
    async function createAgent(sessionId, initial, { source = 'startup', header = {} } = {}) {
      let selection = initial
      const agent = { session: { id: sessionId, header }, model: { current: () => selection } }
      agents.set(sessionId, agent)
      const listener = listeners.get('agent/created')
      assert.equal(typeof listener, 'function')
      await listener({ agent, source })
      return {
        select(next) { selection = next },
        async checkFast(enabled, supported = true, pair = selection) {
          assert.deepEqual(await rpc({ action: 'fast-get', sessionId, ...pair }), { ok: true, value: { supported, enabled } }, sessionId)
        },
        setFast(enabled, pair = selection) { return rpc({ action: 'fast-set', sessionId, ...pair, enabled }) },
        async stream({ purpose, direct = false } = {}) {
          const { provider, model } = selection
          const adapter = adapters.get(provider)
          const options = { provider, model, sessionId, purpose, messages: [{ role: 'user', content: [{ type: 'text', text: 'test' }] }] }
          const target = direct ? adapter : await adapter.prepareCall(provider, model)
          const chunks = await Array.fromAsync(target.stream(options))
          assert.equal(chunks.at(-1)?.reason?.kind, 'stop', JSON.stringify(chunks))
        },
        async checkTier(expected, options) {
          const before = tiers.length
          await this.stream(options)
          assert.deepEqual(tiers.slice(before), [expected], sessionId)
        },
      }
    }
    return { adapters, tool, rpc, createAgent, dispose, get updates() { return updates } }
  }
  return { id, providers, mount, domains, definitions, tiers, get requests() { return requests }, accessFor }
}

test('Host RPC and tool share dynamic refresh, account cache and native adapter metadata', async t => {
  const f = await fixture(t)
  const host = await f.mount()
  const { tool, adapters, rpc } = host
  assert.equal(f.requests, 0, 'listing account metadata must not authenticate or fetch')
  const before = await tool.execute({ action: 'list' })
  assert.equal(before.accounts[0].modelCatalog.source, 'builtin')
  const refresh = await tool.execute({ action: 'refresh-models', id: f.id })
  assert.equal(refresh.accounts[0].modelCatalog.source, 'online')
  assert.equal(refresh.accounts[0].modelCatalog.count, 1)
  assert.equal(f.requests, 1)
  const provider = refresh.accounts[0].provider
  assert.deepEqual((await adapters.get(provider).listModels(provider)).map(m => m.id), [model])
  assert.equal(f.requests, 1, 'ready respects refresh TTL')
  const result = await rpc({ action: 'refresh-models', id: f.id })
  assert.equal(result.ok, true)
  assert.deepEqual(result.value, refresh)
  assert.equal(f.requests, 2)
  assert.ok(host.updates >= 2)
  const persisted = JSON.stringify([...f.domains.values()])
  for (const secret of [f.accessFor('synthetic-account'), 'synthetic-refresh', 'synthetic-account']) assert.ok(!persisted.includes(secret))
  await tool.execute({ action: 'remove', id: f.id })
  assert.deepEqual(f.domains.get('codex_subscribe_model_catalog'), { entries: {} })
})

test('Fast preference is captured only for fresh sessions and claimed by the first supported chat pair', async t => {
  const f = await fixture(t, { models: [catalogRow(model), catalogRow(otherModel), catalogRow(standardModel, false)],
    accountIds: ['synthetic-account', 'synthetic-backup'] })
  const host = await f.mount()
  const pair = { provider: f.providers.get('test-0'), model }
  const alternate = { ...pair, model: otherModel }
  const standard = { ...pair, model: standardModel }
  const backup = { ...pair, provider: f.providers.get('test-1') }
  await Promise.all([pair, backup].map(({ provider }) => host.adapters.get(provider).listModels(provider)))

  const first = await host.createAgent('first', pair)
  const beforeOn = await host.createAgent('created-before-on', pair)
  assert.deepEqual(f.definitions.get(fastDomain)?.global.initial, { enabled: false })
  await first.checkFast(false)
  await first.checkTier(undefined)
  assert.deepEqual(await first.setFast(true), { ok: true, value: { supported: true, enabled: true } })
  assert.deepEqual(f.domains.get(fastDomain), { enabled: true })
  await beforeOn.checkFast(false)
  const before = f.tiers.length
  await Promise.all([first.stream(), first.stream({ direct: true }), first.stream({ purpose: 'review' }), beforeOn.stream()])
  assert.deepEqual(f.tiers.slice(before).sort(), ['priority', 'priority', undefined, undefined])
  assert.equal((await first.setFast(false, alternate)).ok, false, 'do not persist a change for a non-selected pair')
  await first.checkFast(false, false, { ...pair, provider: 'deepseek' })

  for (const [name, source, header] of [
    ['resumed', 'resume'], ['cleared', 'clear'], ['compacted', 'compact'],
    ['fork-with-parent', 'startup', { parentSession: 'first' }],
    ['seeded-fork', 'startup', { isSeeded: true }], ['subagent', 'startup', { origin: 'subagent' }],
  ]) {
    const agent = await host.createAgent(name, pair, { source, header })
    await agent.checkFast(false)
    await agent.checkTier(undefined)
  }

  const inherited = await host.createAgent('claimed-by-rpc', alternate)
  await inherited.checkTier(undefined, { purpose: 'review' })
  inherited.select(standard)
  await inherited.checkFast(false, false)
  assert.equal((await inherited.setFast(false)).ok, false, 'do not persist a change for a model without Fast capability')
  await inherited.checkTier(undefined)
  assert.deepEqual(f.domains.get(fastDomain), { enabled: true })
  inherited.select(pair)
  await inherited.checkFast(true)
  await inherited.checkTier('priority')
  for (const other of [alternate, backup]) {
    inherited.select(other)
    await inherited.checkFast(false)
    await inherited.checkTier(undefined)
  }
  inherited.select(pair)
  await inherited.checkFast(true)

  const streamClaim = await host.createAgent('claimed-by-stream', alternate)
  await streamClaim.checkTier('priority', { direct: true })
  streamClaim.select(pair)
  await streamClaim.checkFast(false)
  streamClaim.select(alternate)
  await streamClaim.checkFast(true)

  const beforeOff = await host.createAgent('created-before-off', pair)
  assert.deepEqual(await first.setFast(false), { ok: true, value: { supported: true, enabled: false } })
  assert.deepEqual(f.domains.get(fastDomain), { enabled: false })
  await first.checkTier(undefined)
  await beforeOff.checkTier('priority')
  await inherited.checkFast(true)
  const afterOff = await host.createAgent('created-after-off', pair)
  await afterOff.checkFast(false)
  await afterOff.checkTier(undefined)
})

test('Fast profile preference survives a Host reopen without persisting live session choices', async t => {
  const f = await fixture(t)
  const pair = { provider: f.providers.get('test-0'), model }
  let host = await f.mount()
  await host.adapters.get(pair.provider).listModels(pair.provider)
  const original = await host.createAgent('original', pair)
  assert.equal((await original.setFast(true)).ok, true)
  await host.dispose()

  host = await f.mount()
  await host.adapters.get(pair.provider).listModels(pair.provider)
  const resumed = await host.createAgent('original', pair, { source: 'resume' })
  await resumed.checkFast(false)
  const fresh = await host.createAgent('fresh', pair)
  await fresh.checkFast(true)
  assert.equal((await fresh.setFast(false)).ok, true)
  await host.dispose()

  host = await f.mount()
  await host.adapters.get(pair.provider).listModels(pair.provider)
  const afterOff = await host.createAgent('fresh-after-reopen', pair)
  await afterOff.checkFast(false)
})
