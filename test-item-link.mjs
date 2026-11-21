// Stable item links (/i/<itemId>) are pointers, not grants.
//
// The read half of the contract: an agent that already has read permission can
// use a link or a bare id, and an agent without permission gets exactly the
// refusal it gets for a name. The page half follows below.
import { HARNESS, FakeD1, makeEnv, seedState, putSession, legacyCipherRow, login, call, mcpCall, mcpText, tokenHash, makeReporter } from './test-support/broker-harness.mjs'

const { pass, fail, finish } = makeReporter()
const link = 'https://broker.test/i/' + HARNESS.ITEM_ID

// 1. An agent with an existing read grant uses the link, the bare id, and the
//    name interchangeably; none of them creates a request.
{
  const env = makeEnv({ legacy: new FakeD1({ cipherRows: [await legacyCipherRow()] }) })
  await seedState(env)
  await putSession(env)
  await login(env)
  const byLink = await mcpCall(env, 'get_secret', { name: link })
  const byId = await mcpCall(env, 'get_secret', { name: HARNESS.ITEM_ID })
  const byName = await mcpCall(env, 'get_secret', { name: HARNESS.ITEM })
  const ok = [byLink, byId, byName].every((result) => mcpText(result) === HARNESS.PASSWORD)
  if (ok) pass('1 a permitted agent reads the value through the link, the bare id and the name')
  else fail('1 permitted agent', JSON.stringify({ link: mcpText(byLink), id: mcpText(byId), name: mcpText(byName) }).slice(0, 240))

  // get_credential accepts the same references.
  const credential = await mcpCall(env, 'get_credential', { name: link })
  const parsed = JSON.parse(mcpText(credential))
  if (parsed.password === HARNESS.PASSWORD) pass('1b get_credential accepts the link too')
  else fail('1b get_credential link', mcpText(credential).slice(0, 200))
}

// 2. No permission, no value: a link must not behave like a capability.
{
  const denied = makeEnv()
  await seedState(denied, {
    agents: {
      [HARNESS.AGENT]: {
        hash: await tokenHash(),
        allow: [], groups: [], allowAll: false, write: false, legacy: true, account: HARNESS.ACCT, createdAt: '2024-01-01',
      },
    },
    policies: {},
  })
  await putSession(denied)
  const refused = await mcpCall(denied, 'get_secret', { name: link })
  const text = mcpText(refused)
  if (refused.body?.result?.isError === true && !text.includes(HARNESS.PASSWORD)) {
    pass('2 an agent without permission gets the normal refusal, not the value')
  } else {
    fail('2 no-permission link', text.slice(0, 220))
  }
}

// 3. An anonymous browser sees the id and the guidance, never the value and
//    never the name.
{
  const anonymous = makeEnv()
  await seedState(anonymous)
  const page = await call(anonymous, '/i/' + HARNESS.ITEM_ID)
  const html = await page.text()
  if (page.status === 200 && html.includes(HARNESS.ITEM_ID) && !html.includes(HARNESS.PASSWORD) && !html.includes(HARNESS.ITEM)) {
    pass('3 an anonymous visit shows the id, no name and no value')
  } else {
    fail('3 link page', `status=${page.status} name=${html.includes(HARNESS.ITEM)} value=${html.includes(HARNESS.PASSWORD)}`.slice(0, 200))
  }
}

// 4. Locked: not even the name. A session cookie without an unlocked vault is
//    the exact state the console shows as 已锁定.
{
  const locked = makeEnv()
  await seedState(locked)
  const cookie = await login(locked)
  const page = await call(locked, '/i/' + HARNESS.ITEM_ID, { headers: { cookie } })
  const html = await page.text()
  const hidesName = !html.includes(HARNESS.ITEM)
  const hidesValue = !html.includes(HARNESS.PASSWORD)
  if (page.status === 200 && html.includes(HARNESS.ITEM_ID) && hidesName && hidesValue) {
    pass('4 a locked vault hides the item name on the link page')
  } else {
    fail('4 locked page', `status=${page.status} leaksName=${!hidesName} leaksValue=${!hidesValue}`.slice(0, 200))
  }
}

// 5. Unlocked, the page may show the name, and still never the value.
{
  const env = makeEnv()
  await seedState(env)
  await putSession(env)
  const page = await call(env, '/i/' + HARNESS.ITEM_ID)
  const html = await page.text()
  if (html.includes(HARNESS.ITEM) && !html.includes(HARNESS.PASSWORD)) pass('5 an unlocked console shows the name but still no value')
  else fail('5 unlocked page', `name=${html.includes(HARNESS.ITEM)} value=${html.includes(HARNESS.PASSWORD)}`.slice(0, 200))
}

// 6. The read keeps the existing secret.read event and records how the item was
//    referenced, so an operator can tell a link read from a name read.
{
  const audited = makeEnv({ legacy: new FakeD1({ cipherRows: [await legacyCipherRow()] }) })
  await seedState(audited)
  await putSession(audited)
  const cookie = await login(audited)
  await mcpCall(audited, 'get_secret', { name: link })
  const state = await (await call(audited, '/api/state', { headers: { cookie } })).json()
  const entry = (state.audit || []).find((row) => row.event === 'secret.read' && row.reference === 'link')
  if (entry && entry.name === HARNESS.ITEM && entry.via === 'agent') pass('6 secret.read records reference=link')
  else fail('6 audit reference', JSON.stringify((state.audit || []).filter((row) => row.event === 'secret.read').slice(0, 2)).slice(0, 220))
}

finish()
