// Stable item links (/i/<itemId>) are pointers, not grants.
//
// The page half of the contract: opening the link never shows a value, and
// while the vault is locked it does not even show the item name.
import { HARNESS, makeEnv, seedState, putSession, login, call, makeReporter } from './test-support/broker-harness.mjs'

const { pass, fail, finish } = makeReporter()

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

finish()
