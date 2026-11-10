import { HARNESS, FakeD1, makeEnv, seedState, putSession, legacyCipherRow, call, makeReporter } from './test-support/broker-harness.mjs'

const { pass, fail, finish } = makeReporter()

// 1. Unauthenticated request to /api/proxy returns 401
{
  const env = makeEnv({ legacy: new FakeD1({ cipherRows: [await legacyCipherRow()] }) })
  await seedState(env)
  await putSession(env)
  const res = await call(env, '/api/proxy?target=https://api.openai.com/v1/models&secret=' + encodeURIComponent(HARNESS.ITEM))
  if (res.status === 401) {
    pass('1 /api/proxy requires agent bearer token (returns 401)')
  } else {
    fail('1 /api/proxy unauthenticated', 'status=' + res.status)
  }
}

// 2. Missing target parameter returns 400
{
  const env = makeEnv({ legacy: new FakeD1({ cipherRows: [await legacyCipherRow()] }) })
  await seedState(env)
  await putSession(env)
  const res = await call(env, '/api/proxy?secret=' + encodeURIComponent(HARNESS.ITEM), {
    headers: { authorization: 'Bearer ' + HARNESS.AUTH },
  })
  if (res.status === 400) {
    pass('2 /api/proxy requires target parameter (returns 400)')
  } else {
    fail('2 /api/proxy missing target', 'status=' + res.status)
  }
}

// 3. SSRF Protection: Private network target (localhost / 127.0.0.1) is blocked with 403
{
  const env = makeEnv({ legacy: new FakeD1({ cipherRows: [await legacyCipherRow()] }) })
  await seedState(env)
  await putSession(env)
  const res = await call(env, '/api/proxy?target=https://127.0.0.1:8080/internal&secret=' + encodeURIComponent(HARNESS.ITEM), {
    headers: { authorization: 'Bearer ' + HARNESS.AUTH },
  })
  if (res.status === 403) {
    pass('3 /api/proxy blocks private network targets (SSRF protection, returns 403)')
  } else {
    fail('3 /api/proxy SSRF protection', 'status=' + res.status)
  }
}

// 4. Insecure protocol (http://) is rejected with 400
{
  const env = makeEnv({ legacy: new FakeD1({ cipherRows: [await legacyCipherRow()] }) })
  await seedState(env)
  await putSession(env)
  const res = await call(env, '/api/proxy?target=http://api.example.com/v1&secret=' + encodeURIComponent(HARNESS.ITEM), {
    headers: { authorization: 'Bearer ' + HARNESS.AUTH },
  })
  if (res.status === 400) {
    pass('4 /api/proxy enforces https targets only (returns 400 for plain http)')
  } else {
    fail('4 /api/proxy https enforcement', 'status=' + res.status)
  }
}

// 5. Missing secret parameter returns 400
{
  const env = makeEnv({ legacy: new FakeD1({ cipherRows: [await legacyCipherRow()] }) })
  await seedState(env)
  await putSession(env)
  const res = await call(env, '/api/proxy?target=https://api.openai.com/v1/models', {
    headers: { authorization: 'Bearer ' + HARNESS.AUTH },
  })
  if (res.status === 400) {
    pass('5 /api/proxy requires secret name (returns 400)')
  } else {
    fail('5 /api/proxy missing secret name', 'status=' + res.status)
  }
}

// 6. Authorized request correctly injects Secret into upstream request and returns response
{
  const env = makeEnv({ legacy: new FakeD1({ cipherRows: [await legacyCipherRow()] }) })
  await seedState(env, {
    policies: { [HARNESS.ITEM]: { noApproval: true } },
    grants: {
      [`${HARNESS.AGENT}\u0000${HARNESS.ITEM}`]: {
        agent: HARNESS.AGENT,
        name: HARNESS.ITEM,
        itemId: HARNESS.ITEM_ID,
        action: 'secret.read',
        mode: 'share',
        reads: 0,
        maxReads: null,
        account: HARNESS.ACCT,
        expiresAt: Date.now() + 3600000,
      },
    },
  })
  await putSession(env)

  const originalFetch = globalThis.fetch
  let intercepted = null
  globalThis.fetch = async (input, init) => {
    const urlStr = String(input)
    if (urlStr.includes('api.openai.com')) {
      intercepted = { url: urlStr, headers: init?.headers, method: init?.method }
      return new Response(JSON.stringify({ success: true, model: 'mock-gpt-4' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return originalFetch(input, init)
  }

  try {
    const res = await call(env, '/api/proxy?target=' + encodeURIComponent('https://api.openai.com/v1/models') + '&secret=' + encodeURIComponent(HARNESS.ITEM), {
      method: 'GET',
      headers: {
        authorization: 'Bearer ' + HARNESS.AUTH,
        'x-custom-trace': 'trace-12345',
      },
    })
    const body = await res.json().catch(() => ({}))

    const authHeader = intercepted?.headers?.get?.('authorization') || ''
    const traceHeader = intercepted?.headers?.get?.('x-custom-trace') || ''

    if (res.status === 200 && body.success === true && authHeader === 'Bearer ' + HARNESS.PASSWORD && traceHeader === 'trace-12345') {
      pass('6 /api/proxy forwards request with injected secret without echoing value to agent')
    } else {
      fail('6 /api/proxy secret injection', 'status=' + res.status + ' auth=' + authHeader + ' body=' + JSON.stringify(body))
    }
  } finally {
    globalThis.fetch = originalFetch
  }
}

// 7. Custom Header Template (e.g. x-api-key: {SECRET}) works as expected
{
  const env = makeEnv({ legacy: new FakeD1({ cipherRows: [await legacyCipherRow()] }) })
  await seedState(env, {
    policies: { [HARNESS.ITEM]: { noApproval: true } },
    grants: {
      [`${HARNESS.AGENT}\u0000${HARNESS.ITEM}`]: {
        agent: HARNESS.AGENT,
        name: HARNESS.ITEM,
        itemId: HARNESS.ITEM_ID,
        action: 'secret.read',
        mode: 'share',
        reads: 0,
        maxReads: null,
        account: HARNESS.ACCT,
        expiresAt: Date.now() + 3600000,
      },
    },
  })
  await putSession(env)

  const originalFetch = globalThis.fetch
  let intercepted = null
  globalThis.fetch = async (input, init) => {
    const urlStr = String(input)
    if (urlStr.includes('api.anthropic.com')) {
      intercepted = { url: urlStr, headers: init?.headers, method: init?.method }
      return new Response(JSON.stringify({ content: 'mock answer' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return originalFetch(input, init)
  }

  try {
    const res = await call(env, '/api/proxy?target=' + encodeURIComponent('https://api.anthropic.com/v1/messages') + '&secret=' + encodeURIComponent(HARNESS.ITEM), {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + HARNESS.AUTH,
        'x-broker-header': 'x-api-key: {SECRET}',
      },
      body: JSON.stringify({ prompt: 'hi' }),
    })
    const body = await res.json().catch(() => ({}))

    const apiKeyHeader = intercepted?.headers?.get?.('x-api-key') || ''

    if (res.status === 200 && apiKeyHeader === HARNESS.PASSWORD && res.headers.get('x-broker-proxied') === '1') {
      pass('7 /api/proxy supports custom X-Broker-Header template (e.g. x-api-key)')
    } else {
      fail('7 /api/proxy custom header template', 'status=' + res.status + ' x-api-key=' + apiKeyHeader)
    }
  } finally {
    globalThis.fetch = originalFetch
  }
}

finish()
