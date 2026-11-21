// Notes were stored but dropped on every read path: the item list, the agent
// tools and the link card all omitted them, so the operator saw an empty field
// and the agent had no way to learn what a credential was for.
//
// This suite pins both halves and the boundary between them: an agent sees the
// notes only for an item it may already read.
import { HARNESS, FakeD1, makeEnv, seedState, putSession, legacyCipherRow, login, call, mcpCall, mcpText, tokenHash, makeReporter } from './test-support/broker-harness.mjs'

const { pass, fail, finish } = makeReporter()
const NOTES = 'MCP 配置\n{"mcpServers":{"broker":{"command":"npx"}}}\n选的 api: tavily\n分类: ai/搜索'

const env = makeEnv({ legacy: new FakeD1({ cipherRows: [await legacyCipherRow({ notes: NOTES })] }) })
await seedState(env)
await putSession(env)
const cookie = await login(env)

// 1. The item list the console reads carries the notes, newlines intact.
{
  const payload = await (await call(env, '/api/items', { headers: { cookie } })).json()
  const item = (payload.items || []).find((entry) => entry.name === HARNESS.ITEM)
  if (item && item.notes === NOTES) pass('1 /api/items returns the notes unchanged')
  else fail('1 /api/items notes', JSON.stringify(item?.notes ?? null).slice(0, 120))
}

// 2. get_secret keeps the value as the first block and puts the notes in a
//    second, labelled block.
{
  const result = await mcpCall(env, 'get_secret', { name: HARNESS.ITEM })
  const blocks = result.body?.result?.content || []
  if (blocks[0]?.text === HARNESS.PASSWORD && String(blocks[1]?.text || '').includes(NOTES)) pass('2 get_secret returns the value plus the notes')
  else fail('2 get_secret notes', JSON.stringify(blocks).slice(0, 200))
}

// 3. get_credential adds a notes field.
{
  const result = await mcpCall(env, 'get_credential', { name: HARNESS.ITEM })
  const parsed = JSON.parse(mcpText(result))
  if (parsed.notes === NOTES) pass('3 get_credential returns the notes')
  else fail('3 get_credential notes', JSON.stringify(parsed).slice(0, 160))
}

// 4. list_secrets shows notes for an item this agent may read.
{
  const result = await mcpCall(env, 'list_secrets', {})
  const listed = JSON.parse(mcpText(result)).items.find((entry) => entry.name === HARNESS.ITEM)
  if (listed && listed.notes === NOTES) pass('4 list_secrets includes the notes for a granted item')
  else fail('4 list_secrets notes', JSON.stringify(listed).slice(0, 200))
}

// 5. Without permission, the notes are not a side channel: no notes in the
//    listing and no notes in the refusal.
{
  const denied = makeEnv({ legacy: new FakeD1({ cipherRows: [await legacyCipherRow({ notes: NOTES })] }) })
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
  const list = await mcpCall(denied, 'list_secrets', {})
  const listed = (JSON.parse(mcpText(list)).items || []).find((entry) => entry.name === HARNESS.ITEM)
  const read = await mcpCall(denied, 'get_secret', { name: HARNESS.ITEM })
  const refusedText = JSON.stringify(read.body?.result ?? {})
  if (listed && !('notes' in listed) && read.body?.result?.isError === true && !refusedText.includes('MCP 配置')) {
    pass('5 an agent without permission gets neither the notes nor the value')
  } else {
    fail('5 no-permission notes', JSON.stringify({ listed, isError: read.body?.result?.isError }).slice(0, 240))
  }
}

// 6. The link page shows the notes when the console is unlocked, and keeps the
//    line breaks; anonymous and locked visits do not.
{
  const unlockedPage = await (await call(env, '/i/' + HARNESS.ITEM_ID)).text()
  const anonymous = makeEnv({ legacy: new FakeD1({ cipherRows: [await legacyCipherRow({ notes: NOTES })] }) })
  await seedState(anonymous)
  const anonymousPage = await (await call(anonymous, '/i/' + HARNESS.ITEM_ID)).text()
  const locked = makeEnv({ legacy: new FakeD1({ cipherRows: [await legacyCipherRow({ notes: NOTES })] }) })
  await seedState(locked)
  const lockedCookie = await login(locked)
  const lockedPage = await (await call(locked, '/i/' + HARNESS.ITEM_ID, { headers: { cookie: lockedCookie } })).text()
  const shows = unlockedPage.includes('MCP 配置') && unlockedPage.includes('\n')
  if (shows && !anonymousPage.includes('MCP 配置') && !lockedPage.includes('MCP 配置')) {
    pass('6 the link page shows notes only while unlocked')
  } else {
    fail('6 link page notes', JSON.stringify({ unlocked: shows, anonymous: anonymousPage.includes('MCP 配置'), locked: lockedPage.includes('MCP 配置') }).slice(0, 200))
  }
}

// 7. The console detail renders notes through the HTML escaper, so a snippet
//    containing markup cannot inject anything.
{
  const { uiHtml } = await import('./src/ui.js')
  const renders = /esc\(item\.notes\)/.test(uiHtml) && />备注</.test(uiHtml)
  if (renders) pass('7 the item detail renders notes with esc()')
  else fail('7 ui notes rendering', 'missing esc(item.notes) or 备注 card')
}

finish()
