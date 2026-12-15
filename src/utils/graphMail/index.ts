// Microsoft Graph mail sender (Node 18+, no dependencies). Same pattern as publicsafety-mcp-server-ts utils/graphMail.ts.
// Entra app registration, client-credentials flow, Mail.Send *application* permission with admin consent,
// restricted in Exchange Online to the sender mailbox.
//
// Env (read lazily, per call):
//   GRAPH_TENANT_ID, GRAPH_CLIENT_ID, GRAPH_CLIENT_SECRET, GRAPH_MAIL_SENDER (e.g. no.reply@franklintn.gov)
// Optional:
//   GRAPH_LOGIN_HOST (default login.microsoftonline.com), GRAPH_API_HOST (default graph.microsoft.com)
//   GCC uses the commercial hosts above. GCC High / DoD: login.microsoftonline.us / graph.microsoft.us.
//
// Usage:
//   import { sendMail } from '@/utils/graphMail'
//   await sendMail({ to: ['a@franklintn.gov'], subject: 'Hi', body: '<b>Hi</b>', html: true })

const TOKEN_EXPIRY_MARGIN_MS = 60 * 1000
const REQUEST_TIMEOUT_MS = 30 * 1000
const MAX_ATTEMPTS = 3

export class MailConfigError extends Error {}

export class GraphMailError extends Error {
  constructor(message: string, public status?: number, public code?: string) {
    super(message)
  }
}

export interface MailAttachment {
  name: string
  contentType: string          // e.g. 'application/pdf'
  content: Buffer | string     // Buffer, or an already base64-encoded string
  /** Set to show the file inside the HTML body as `<img src="cid:...">` instead of as a visible attachment. */
  contentId?: string
}

export interface SendMailOptions {
  to: string[]
  subject: string
  body: string
  html?: boolean               // default false (plain text)
  cc?: string[]
  bcc?: string[]
  replyTo?: string[]
  attachments?: MailAttachment[]   // keep total under ~3 MB; larger files need an upload session
}

interface MailConfig {
  tenantId: string
  clientId: string
  clientSecret: string
  sender: string
  loginHost: string
  apiHost: string
}

let cachedToken: { token: string; expiresAt: number } | undefined
let pendingToken: Promise<string> | undefined

export const getMailConfig = (): MailConfig => {

  const tenantId = process.env.GRAPH_TENANT_ID
  const clientId = process.env.GRAPH_CLIENT_ID
  const clientSecret = process.env.GRAPH_CLIENT_SECRET
  const sender = process.env.GRAPH_MAIL_SENDER

  const missing = [
    ['GRAPH_TENANT_ID', tenantId],
    ['GRAPH_CLIENT_ID', clientId],
    ['GRAPH_CLIENT_SECRET', clientSecret],
    ['GRAPH_MAIL_SENDER', sender]
  ].filter(([, value]) => !value).map(([name]) => name)

  if(missing.length > 0) {
    throw new MailConfigError(`Graph mail is not configured: set ${ missing.join(', ') }`)
  }

  return {
    tenantId: tenantId!,
    clientId: clientId!,
    clientSecret: clientSecret!,
    sender: sender!,
    loginHost: process.env.GRAPH_LOGIN_HOST || 'login.microsoftonline.com',
    apiHost: process.env.GRAPH_API_HOST || 'graph.microsoft.com'
  }
}

// Comma or semicolon separated list (e.g. from an env var).
export const parseRecipients = (value: string | undefined): string[] =>
  (value ?? '').split(/[,;]/).map(address => address.trim()).filter(Boolean)

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const fetchToken = async (config: MailConfig): Promise<string> => {

  const response = await fetch(`https://${ config.loginHost }/${ encodeURIComponent(config.tenantId) }/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      scope: `https://${ config.apiHost }/.default`,
      grant_type: 'client_credentials'
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  })

  const data = (await response.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string; error?: string }

  if(!response.ok || !data.access_token) {
    throw new GraphMailError(`Graph token request failed (${ response.status }): ${ data.error_description ?? data.error ?? 'no detail' }`, response.status, data.error)
  }

  cachedToken = { token: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000 }

  return data.access_token
}

// Cached, and concurrent callers share one in-flight token request.
const getAccessToken = async (config: MailConfig): Promise<string> => {

  if(cachedToken && cachedToken.expiresAt - TOKEN_EXPIRY_MARGIN_MS > Date.now()) {
    return cachedToken.token
  }

  pendingToken ??= fetchToken(config).finally(() => { pendingToken = undefined })

  return pendingToken
}

const toRecipients = (addresses: string[] | undefined) =>
  (addresses ?? []).map(address => ({ emailAddress: { address } }))

export const sendMail = async (options: SendMailOptions): Promise<void> => {

  if(options.to.length === 0) {
    throw new MailConfigError('No recipients configured')
  }

  const config = getMailConfig()

  const payload = JSON.stringify({
    message: {
      subject: options.subject,
      body: { contentType: options.html ? 'HTML' : 'Text', content: options.body },
      toRecipients: toRecipients(options.to),
      ccRecipients: toRecipients(options.cc),
      bccRecipients: toRecipients(options.bcc),
      replyTo: toRecipients(options.replyTo),
      attachments: (options.attachments ?? []).map(attachment => ({
        '@odata.type': '#microsoft.graph.fileAttachment',
        name: attachment.name,
        contentType: attachment.contentType,
        contentBytes: Buffer.isBuffer(attachment.content) ? attachment.content.toString('base64') : attachment.content,
        ...(attachment.contentId ? { contentId: attachment.contentId, isInline: true } : {})
      }))
    },
    saveToSentItems: false
  })

  for(let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {

    const token = await getAccessToken(config)

    const response = await fetch(`https://${ config.apiHost }/v1.0/users/${ encodeURIComponent(config.sender) }/sendMail`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ token }`, 'Content-Type': 'application/json' },
      body: payload,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })

    // Graph answers 202 Accepted with no body on success.
    if(response.status === 202) return

    if(response.status === 401) cachedToken = undefined

    // Retry once the token is refreshed (401), or when throttled / transiently unavailable.
    const retryable = response.status === 401 || response.status === 429 || response.status === 503 || response.status === 504

    if(retryable && attempt < MAX_ATTEMPTS) {
      const retryAfter = Number(response.headers.get('retry-after'))
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 30) * 1000 : attempt * 1000)
      continue
    }

    const data = (await response.json().catch(() => ({}))) as { error?: { code?: string; message?: string } }

    throw new GraphMailError(
      `Graph sendMail failed (${ response.status }): ${ data.error?.code ?? '' } ${ data.error?.message ?? 'no detail' }`.trim(),
      response.status,
      data.error?.code
    )
  }
}
