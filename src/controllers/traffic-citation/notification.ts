import asyncHandler from '@/middleware/async'
import { ErrorResponse } from '@/utils/errorResponse'
import editorTracking from '@/utils/editorTracking'
import { Notification } from '@/models/traffic-citation'
import { resolveRequest, offensesOf } from '@/utils/requestGroup'
import logger from '@/utils/logger'
import { sendMail, getMailConfig, parseRecipients, MailConfigError, type MailAttachment } from '@/utils/graphMail'
import { EMAIL_PICTURES } from '@/utils/emailAssets'
import { deriveStatus } from './requester'

// Types
import { Request, Response, NextFunction } from 'express'
import { Model } from 'sequelize'
import { ControllerResponse } from '@/controllers/types'
import * as Types from '@/models/traffic-citation/types'

type NotificationRecord = Model<Types.NotificationInterface> & Types.NotificationInterface

const MAX_SUBJECT = 200
const MAX_HTML = 500_000

interface EmailBody { subject?: string, html?: string }

/** The email's letterhead pictures: the HTML says src="header.png", the message carries the files inline and shows them through cid:. */
const withInlinePictures = (html: string): { html: string, attachments: MailAttachment[] } => {
  const attachments: MailAttachment[] = []
  let out = html

  for(const picture of EMAIL_PICTURES) {
    const placeholder = `src="${ picture.placeholder }"`
    if(!out.includes(placeholder)) continue

    out = out.split(placeholder).join(`src="cid:${ picture.cid }"`)
    attachments.push({ name: picture.name, contentType: 'image/png', content: picture.base64, contentId: picture.cid })
  }

  return { html: out, attachments }
}

//@desc    Record the answer to "Ready to notify defendant?": NOTIFIED (yes, the email phase sends it) or PENDING. For a linked
//         group the row carries the group's id, and it is only accepted once every offense in the group has been reviewed.
//         The kind must match where the request stands, so a row can never claim something that did not happen.
//         With `email` ({ subject, html }) and status NOTIFIED the defendant's email is sent first (to the request's own address; while
//         EMAIL_DEV_OVERRIDE_TO is set, to that address instead). Not configured, turned off, or no override and real recipients not allowed: 503, nothing saved. A send that fails:
//         502, and the row is saved as PENDING with the reason, so staff can try again. Without `email` the answer is only recorded.
//@route   POST /api/v2/legal/traffic-citation/request/:uuid/notification
//@access  citation.admin
export const createNotification = asyncHandler(async (req: Request<{ uuid: string }, {}, { kind?: Types.NotificationKind, status?: Types.NotificationStatus, email?: EmailBody }>, res: Response<ControllerResponse & { data: Types.NotificationInterface }>, next: NextFunction) => {
  const { kind, status, email } = req.body
  const sending = status === 'NOTIFIED' && !!email

  // Check the mail settings before doing any work
  if(sending) {
    if(process.env.EMAIL_SEND_ENABLED !== 'true') {
      return next(new ErrorResponse('Email sending is turned off (EMAIL_SEND_ENABLED is not true)', 503))
    }

    // Safeguard: whatever NODE_ENV says, an email only goes to the override address. Sending to real defendants has to be asked
    // for on purpose with EMAIL_ALLOW_REAL_RECIPIENTS=true, which is set only where the app is really live (test deployments,
    // development or production builds alike, keep the override instead).
    if(parseRecipients(process.env.EMAIL_DEV_OVERRIDE_TO).length === 0 && process.env.EMAIL_ALLOW_REAL_RECIPIENTS !== 'true') {
      return next(new ErrorResponse('Email sending is blocked: set EMAIL_DEV_OVERRIDE_TO (test address), or EMAIL_ALLOW_REAL_RECIPIENTS=true where the app is live', 503))
    }

    try {
      getMailConfig()
    } catch(error) {
      return next(new ErrorResponse(error instanceof MailConfigError ? error.message : 'Email is not configured', 503))
    }

    if(typeof email.subject !== 'string' || !email.subject.trim() || email.subject.length > MAX_SUBJECT || typeof email.html !== 'string' || !email.html.trim() || email.html.length > MAX_HTML) {
      return next(new ErrorResponse('The email needs a subject (up to 200 characters) and its HTML', 400))
    }
  }

  const found = await resolveRequest(req.params.uuid)

  if(!found) {
    return next(new ErrorResponse(`Unable to find request by uuid ${ req.params.uuid }`, 404))
  }

  const { requester: request, group, members } = found
  const offenses = await offensesOf(members)
  const standing = deriveStatus(offenses)
  // Every offense is decided: nothing is owed to the defendant about it later except the certificate, which is not a notification
  const decided = standing === 'COMPLETED' || standing === 'AWAITING_CERTIFICATE'

  // The defendant is told once, when every offense (in every linked request) has been reviewed: nothing is owed while any
  // offense is still Submitted or Under review. deriveStatus puts those first, so a COMPLETED, AWAITING_CERTIFICATE or MORE_INFO standing means none is.
  const fits =
    kind === 'CANCELLED' ? standing === 'CANCELLED' :
    kind === 'DRIVING_SCHOOL' ? !group && request.requestType === 'DRIVING_SCHOOL' && decided :
    kind === 'MORE_INFO' ? (!group ? request.requestType === 'CORRECTABLE' : true) && standing === 'MORE_INFO' :
    (!group ? request.requestType === 'CORRECTABLE' : true) && decided

  if(!fits) {
    const waiting = standing === 'SUBMITTED' || standing === 'UNDER_REVIEW'

    return next(new ErrorResponse(waiting ? 'Part of this request is still waiting on staff. The defendant is notified once everything has been reviewed' : `A ${ kind } notification does not fit where this request stands`, 409))
  }

  const createdBy = editorTracking(req).updatedBy
  let sentAt: Date | null = null

  if(sending) {
    const override = parseRecipients(process.env.EMAIL_DEV_OVERRIDE_TO)
    const to = override.length > 0 ? override : [request.email]

    if(!to[0]) {
      return next(new ErrorResponse('This request has no email address to send to', 422))
    }

    const { html, attachments } = withInlinePictures(email!.html!)
    // While the override is on, the subject says who the email was meant for (the address itself never goes in the log)
    const subject = override.length > 0 ? `[DEV, for ${ request.email }] ${ email!.subject }` : email!.subject!

    try {
      await sendMail({ to, subject, body: html, html: true, attachments })
      sentAt = new Date()
    } catch(error) {
      const detail = error instanceof Error ? error.message : 'unknown error'
      logger.error({ request: request.uuid, kind, detail }, 'Defendant email failed')

      await Notification.create({ parentId: request.uuid, groupId: group?.uuid ?? null, kind, status: 'PENDING', sendError: detail.slice(0, 500), createdBy } as Types.NotificationInterface)

      return next(new ErrorResponse(`Email failed: ${ detail }`, 502))
    }

    logger.info({ request: request.uuid, kind, overridden: override.length > 0 }, 'Defendant email sent')
  }

  const notification = await Notification.create({
    parentId: request.uuid,
    groupId: group?.uuid ?? null,
    kind,
    status,
    sentAt,
    createdBy
  } as Types.NotificationInterface) as NotificationRecord

  res.status(201).json({ success: true, data: notification })
})
