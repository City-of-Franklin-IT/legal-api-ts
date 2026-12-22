// The "we got your request" email sent after a public submission. Built here, so the defendant's browser never chooses what is sent or to whom.
// The wording is a placeholder for the court to confirm.

import logger from '@/utils/logger'
import { sendMail, getMailConfig, parseRecipients } from '@/utils/graphMail'
import { withInlinePictures } from '@/utils/emailAssets'

export interface ConfirmationInput {
  /** The number in the status link: the group number when two requests were made together. */
  number: string
  citationNumber?: string | null
  spanish: boolean
}

const TEXT = {
  en: {
    subject: 'Franklin Municipal Court: We Received Your Request',
    title: 'REQUEST RECEIVED',
    heading: 'WE RECEIVED YOUR REQUEST:',
    intro: 'Court staff will review it. You do not need to do anything or check back: we will email you when the court has reviewed your request.',
    request: 'REQUEST #',
    citation: 'CITATION #',
    bar: 'See what you submitted:',
    button: 'Open request',
    signIn: 'Keep this email: it has your request number. To open your request, sign in with the email address and phone number you gave when you submitted it.',
    questions: "Questions? Call the Court Clerk's office at 615-794-5362 or email",
    preheader: 'We received your request. We will email you when the court has reviewed it.',
    lang: 'en'
  },
  es: {
    subject: 'Corte Municipal de Franklin: Recibimos su solicitud',
    title: 'SOLICITUD RECIBIDA',
    heading: 'RECIBIMOS SU SOLICITUD:',
    intro: 'El personal de la Corte la revisará. No necesita hacer nada ni volver a consultar: le enviaremos un correo electrónico cuando la Corte haya revisado su solicitud.',
    request: 'SOLICITUD #',
    citation: 'CITACIÓN #',
    bar: 'Vea lo que envió:',
    button: 'Abrir solicitud',
    signIn: 'Guarde este correo: tiene su número de solicitud. Para abrir su solicitud, inicie sesión con el correo electrónico y el número de teléfono que dio al enviarla.',
    questions: '¿Preguntas? Llame a la oficina del Secretario de la Corte al 615-794-5362 o escriba a',
    preheader: 'Recibimos su solicitud. Le enviaremos un correo electrónico cuando la Corte la haya revisado.',
    lang: 'es'
  }
}

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!)

/** Where the status page lives. Empty (the link is left out) when TRAFFIC_CITATION_PUBLIC_URL is not set. */
const statusLinkOf = (number: string, spanish: boolean): string => {
  const base = (process.env.TRAFFIC_CITATION_PUBLIC_URL ?? '').trim().replace(/\/+$/, '')

  // ?lang=es opens the page in Spanish, even at its sign-in step
  return base ? `${ base }/request/${ encodeURIComponent(number) }${ spanish ? '?lang=es' : '' }` : ''
}

const cell = (text: string, value: string, last: boolean): string =>
  `<td class="col${ last ? ' col-last' : '' }" valign="top" style="padding:0 24px 10px 0;"><span style="font-size:12px;font-weight:bold;color:#6b7280;letter-spacing:0.4px;">${ text }</span><br><span style="font-size:16px;font-weight:bold;color:#000000;">${ escapeHtml(value) }</span></td>`

export const confirmationEmail = ({ number, citationNumber, spanish }: ConfirmationInput): { subject: string, html: string } => {
  const text = TEXT[spanish ? 'es' : 'en']
  const link = statusLinkOf(number, !!spanish)
  const citation = citationNumber?.trim()
  // Side by side; the shared .col rule stacks them on a phone
  const rows = `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>${ cell(text.request, number, !citation) }${ citation ? cell(text.citation, citation, true) : '' }</tr></table>`
  // Same bar as the payment email's pay link: the label on the left, the button on the right (stacked on a phone)
  const action = link
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:14px;background-color:#eef4fa;border-radius:6px;"><tr><td class="col" valign="middle" style="padding:12px 16px;"><span style="font-size:15px;font-weight:bold;font-style:italic;color:#0b2f6b;">${ text.bar } </span></td><td class="col col-last mobile-btn-cell" align="right" valign="middle" style="padding:12px 16px;"><table role="presentation" class="mobile-btn" align="right" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" bgcolor="#00488a" style="background-color:#00488a;border-radius:5px;padding:10px 20px;"><a href="${ escapeHtml(link) }" style="display:block;color:#ffffff;font-weight:bold;font-size:15px;text-decoration:none;"><span style="color:#ffffff;">${ text.button }</span></a></td></tr></table></td></tr></table>`
    : ''

  const html = `<!DOCTYPE html>
<html lang="${ text.lang }" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${ text.title }</title>
<style>
@media only screen and (max-width:540px){
  .col{display:block !important;width:100% !important;box-sizing:border-box !important;padding-right:0 !important;padding-bottom:10px !important;}
  .col-last{padding-bottom:0 !important;}
  .outer-pad{padding:18px 16px !important;}
  .mobile-btn-cell{text-align:left !important;padding-top:0 !important;padding-left:16px !important;padding-right:16px !important;padding-bottom:14px !important;}
  .mobile-btn{width:100% !important;}
}
@media (prefers-color-scheme:dark){
  .light-img{display:none !important;}
  .dark-wrap{display:block !important;max-height:none !important;overflow:visible !important;line-height:normal !important;font-size:inherit !important;}
}
</style>
</head>
<body style="margin:0;padding:0;background-color:#f2f2f2;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${ text.preheader }</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f2f2f2;">
<tr><td align="center" style="padding:20px 10px;">
<table role="presentation" width="764" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:764px;background-color:#ffffff;"><tr><td class="outer-pad" style="padding:28px 32px;">
<table role="presentation" width="700" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:700px;background-color:#ffffff;font-family:Calibri,Arial,sans-serif;font-size:15px;line-height:1.5;color:#111827;">
<tr><td style="padding:0;"><img class="light-img" src="header.png" width="700" alt="City of Franklin Municipal Court" style="display:block;width:100%;max-width:700px;height:auto;border:0;">
<div class="dark-wrap" style="display:none;max-height:0;overflow:hidden;mso-hide:all;line-height:0;font-size:0;"><img class="dark-img" src="header-dark.png" width="700" alt="City of Franklin Municipal Court" style="display:block;width:100%;max-width:700px;height:auto;border:0;"></div></td></tr>
<tr><td style="padding:18px 5px 14px 5px;font-family:Calibri,'Segoe UI',Arial,sans-serif;font-size:22px;font-weight:bold;letter-spacing:0.4px;text-align:center;color:#000000;border-bottom:2px solid #e5edf5;">${ text.title }</td></tr>
<tr><td style="padding:0 5px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="padding:18px 0 20px 0;">
    <p style="margin:0 0 8px 0;font-size:18px;font-weight:bold;letter-spacing:0.5px;color:#00488a;">${ text.heading }</p>
    <p style="margin:0 0 14px 0;color:#1f2937;">${ text.intro }</p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid #d1d5db;border-bottom:1px solid #d1d5db;background-color:#f9fafb;"><tr><td style="padding:14px 16px 4px 16px;">${ rows }</td></tr></table>
  </td></tr></table>
  <p style="margin:0 0 4px 0;font-size:14px;color:#1f2937;">${ text.signIn }</p>
${ action }
  <p style="margin:14px 0;font-size:13px;color:#374151;">${ text.questions } <a href="mailto:franklincitycourt@franklintn.gov" style="color:#0563c1;">franklincitycourt@franklintn.gov</a>.</p>
</td></tr>
<tr><td style="padding:0 5px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="border-top:1px solid #0b2f6b;padding:10px 6px 14px 6px;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.5;letter-spacing:0.6px;color:#0b2f6b;">900 Columbia Ave &bull; Franklin, TN 37064 &bull; 615.794.5362 O &bull; 615.591.5633 F &bull; www.franklintn.gov</td></tr></table>
</td></tr>
</table>
</td></tr></table>
</td></tr>
</table>
</body>
</html>`

  return { subject: text.subject, html }
}

/**
 * Send the confirmation to the request's own address (or the override address while EMAIL_DEV_OVERRIDE_TO is set). Never throws and
 * never blocks the request: a failure is only logged. Follows the staff emails' safeguards: EMAIL_SEND_ENABLED must be true, and
 * without an override real recipients need EMAIL_ALLOW_REAL_RECIPIENTS=true.
 */
export const sendConfirmationEmail = async (to: string, input: ConfirmationInput): Promise<void> => {
  try {
    if(process.env.EMAIL_SEND_ENABLED !== 'true') return

    const override = parseRecipients(process.env.EMAIL_DEV_OVERRIDE_TO)

    if(override.length === 0 && process.env.EMAIL_ALLOW_REAL_RECIPIENTS !== 'true') return

    const recipients = override.length > 0 ? override : [to]

    if(!recipients[0]) return

    getMailConfig()

    const { subject, html } = confirmationEmail(input)
    const picture = withInlinePictures(html)

    await sendMail({ to: recipients, subject, body: picture.html, html: true, attachments: picture.attachments })
    logger.info({ number: input.number, overridden: override.length > 0 }, 'Confirmation email sent')
  } catch(error) {
    logger.error({ number: input.number, detail: error instanceof Error ? error.message : 'unknown error' }, 'Confirmation email failed')
  }
}
