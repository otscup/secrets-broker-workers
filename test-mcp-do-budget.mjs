// Durable Object call budget for /mcp.
//
// Every unauthenticated or retried MCP call used to read the whole state
// document two or three times. The counters below are asserted, not just
// printed: the numbers are the contract this test protects.
import { HARNESS, makeEnv, seedState, call, makeReporter } from './test-support/broker-harness.mjs'

const { pass, fail, finish } = makeReporter()
const env = makeEnv()
await seedState(env)

// Every DO interaction goes through env.BROKER_STATE.get(); count those.
let doCalls = 0
const idx = env.BROKER_STATE.get.bind(env.BROKER_STATE)
env.BROKER_STATE.get = (...args) => { doCalls += 1; return idx(...args) }

// Warm-up: the expiry pass is throttled per isolate, so the first request in a
// process may pay for it. Measurements below are steady state.
const measure = async (run) => {
  doCalls = 0
  const result = await run()
  return { doCalls, result }
}

const mcp = (token, body = { jsonrpc: '2.0', id: 1, method: 'ping' }) => call(env, '/mcp', {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
  body: JSON.stringify(body),
})
const initialize = (token) => mcp(token, { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2024-11-05' } })

// 5 first, on purpose: this must be the very first worker request in the
// process, otherwise the sweep throttle has already fired and the assertion
// proves nothing. A read-only request must not start the expiry pass.
{
  const { doCalls: calls, result } = await measure(() => call(env, '/api/version'))
  if (result.status === 200 && calls === 0) pass('5 GET /api/version costs 0 DO reads (first request of the isolate)')
  else fail('5 sweep off the read path', `status=${result.status} do=${calls}`)
}
await call(env, '/api/version')

// 1. No Authorization header at all: refuse before touching the DO.
{
  const { doCalls: calls, result } = await measure(() => mcp(null))
  if (result.status === 401 && calls === 0) pass('1 an unauthenticated /mcp call costs 0 DO reads')
  else fail('1 unauthenticated /mcp', `status=${result.status} do=${calls}`)
  // The OAuth discovery pointer has to survive the early refusal, or a new
  // client can no longer find the authorization server on its first probe.
  const header = result.headers.get('www-authenticate') || ''
  if (/Bearer/.test(header) && /resource_metadata=/.test(header)) pass('1b 401 still advertises the OAuth resource metadata')
  else fail('1b WWW-Authenticate', header || '(empty)')
}

// 2. A bad token repeated five times: one state read, four cached verdicts.
{
  const bad = 'definitely-not-a-broker-token'
  const { doCalls: calls, result } = await measure(async () => {
    const statuses = []
    for (let index = 0; index < 5; index += 1) statuses.push((await mcp(bad)).status)
    return statuses
  })
  if (result.every((status) => status === 401) && calls === 1) pass('2 five bad-token calls cost 1 DO read')
  else fail('2 repeated bad token', `statuses=${result.join(',')} do=${calls}`)
}

// 3. A valid token: initialize and tools/list need the agent record only, so a
//    repeat inside the 60s window is served from the edge verdict.
{
  const { doCalls: calls, result } = await measure(async () => {
    const statuses = []
    for (let index = 0; index < 3; index += 1) statuses.push((await initialize(HARNESS.AUTH)).status)
    return statuses
  })
  if (result.every((status) => status === 200) && calls === 1) pass('3 three authenticated calls within 60s cost 1 DO read')
  else fail('3 valid token repeats', `statuses=${result.join(',')} do=${calls}`)
}

// 4. The accepted trade-off, pinned explicitly: revoking an agent does not
//    invalidate the cached verdict before its 60s TTL runs out.
{
  await seedState(env, { agents: {} })
  const afterRevoke = await initialize(HARNESS.AUTH)
  if (afterRevoke.status === 200) pass('4a a revoked token keeps working inside the 60s window (accepted trade-off)')
  else fail('4a revocation window', `status=${afterRevoke.status}`)
}

finish()
