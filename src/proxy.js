/**
 * Egress Secret Proxy (Zero-Leak API Gateway)
 *
 * Agents invoke external APIs without seeing the secret in plaintext.
 * The Worker injects the secret into the request headers, forwards the call,
 * and logs the outbound dispatch for audit without echoing the value.
 */

export async function handleEgressProxy(request, env, ctx, {
  resolveAgent,
  activeVaultSession,
  connectionAdmission,
  connectionBlockedPayload,
  agentAccess,
  accessRefused,
  addAudit,
  isPrivateHost,
  json,
  fail,
}) {
  const url = new URL(request.url)
  const resolved = await resolveAgent(request, env)
  if (!resolved) return fail('unauthorized', 401)
  const session = await activeVaultSession(env)
  if (!session) return fail('vault locked', 423)

  let targetParam = url.searchParams.get('target') || ''
  if (!targetParam && url.pathname.startsWith('/api/proxy/')) {
    targetParam = url.pathname.slice('/api/proxy/'.length)
    if (url.search) targetParam += url.search
  }
  if (!targetParam) return fail('target URL required (via ?target=... or /api/proxy/https://...)', 400)

  let targetUrl
  try {
    targetUrl = new URL(targetParam)
  } catch {
    return fail('invalid target URL', 400)
  }

  if (targetUrl.protocol !== 'https:') {
    return fail('only https target URLs are allowed', 400)
  }
  if (isPrivateHost(targetUrl.hostname)) {
    return fail('access to private/local targets is forbidden', 403)
  }

  const secretName = request.headers.get('x-broker-secret') || url.searchParams.get('secret') || url.searchParams.get('name') || ''
  if (!secretName) return fail('secret name required (via X-Broker-Secret header or ?secret=...)', 400)

  const admission = await connectionAdmission(env, {
    state: resolved.state, agentName: resolved.name,
    account: session.email || resolved.agent.account || '',
    request, origin: url.origin, plaintextRequested: false, ctx,
  })
  if (!admission.ok) {
    const blocked = connectionBlockedPayload(admission, url.origin)
    return json(blocked, admission.status === 'pending' ? 202 : 403)
  }

  try {
    const access = await agentAccess(env, {
      session, agentName: resolved.name, agent: resolved.agent, state: resolved.state,
      name: secretName, origin: url.origin, ctx, connection: admission.record,
    })
    if (access.status === 'pending') {
      return json({ status: 'pending', requestId: access.requestId, approvalUrl: access.approvalUrl }, 202)
    }
    if (accessRefused(access)) {
      return json({ error: access.error, ...(access.reasonCode ? { reasonCode: access.reasonCode } : {}) }, 403)
    }
    if (access.status === 'notfound') return fail(access.error, 404)

    const secretVal = String(access.value || '')
    const forwardHeaders = new Headers()
    for (const [key, val] of request.headers.entries()) {
      const lk = key.toLowerCase()
      if (lk === 'host' || lk === 'authorization' || lk.startsWith('x-broker-') || lk === 'cf-connecting-ip' || lk === 'cf-ray') continue
      forwardHeaders.set(key, val)
    }

    const customHeaderTpl = request.headers.get('x-broker-header') || ''
    if (customHeaderTpl && customHeaderTpl.includes(':')) {
      const colonIdx = customHeaderTpl.indexOf(':')
      const hName = customHeaderTpl.slice(0, colonIdx).trim()
      const hValTpl = customHeaderTpl.slice(colonIdx + 1).trim()
      forwardHeaders.set(hName, hValTpl.replace(/\{SECRET\}/gi, secretVal))
    } else {
      forwardHeaders.set('authorization', 'Bearer ' + secretVal)
    }

    const forwardReq = {
      method: request.method,
      headers: forwardHeaders,
      redirect: 'follow',
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      forwardReq.body = request.body
    }

    const upstreamRes = await fetch(targetUrl.toString(), forwardReq)

    await addAudit(env, {
      event: 'secret.proxy',
      agent: resolved.name,
      name: secretName,
      target: targetUrl.host,
      status: upstreamRes.status,
    })

    const resHeaders = new Headers(upstreamRes.headers)
    resHeaders.delete('content-encoding')
    resHeaders.set('x-broker-proxied', '1')

    return new Response(upstreamRes.body, {
      status: upstreamRes.status,
      statusText: upstreamRes.statusText,
      headers: resHeaders,
    })
  } catch (error) {
    return fail('proxy dispatch failed: ' + String(error.message ?? error), 502)
  }
}
