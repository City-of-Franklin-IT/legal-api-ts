import asyncHandler from '@/middleware/async'
import { ErrorResponse } from '@/utils/errorResponse'
import editorTracking from '@/utils/editorTracking'
import { Notification } from '@/models/traffic-citation'
import { resolveRequest, offensesOf } from '@/utils/requestGroup'
import logger from '@/utils/logger'
import { sendMail, getMailConfig, parseRecipients, MailConfigError } from '@/utils/graphMail'
import { withInlinePictures } from '@/utils/emailAssets'
import { deriveStatus } from './requester'

// Types
import { Request, Response, NextFunction } from 'express'
import { ControllerResponse } from '@/controllers/types'
import * as Types from '@/models/traffic-citation/types'

const MAX_SUBJECT = 200
const MAX_HTML = 500_000

interface EmailBody { subject?: string, html?: string }

//@desc    Record the answer to "Ready to notify defendant?" (NOTIFIED or PENDING). Accepted only when the kind fits where the
//         request stands and every offense in its group has been reviewed.
//         With `email` ({ subject, html }) and NOTIFIED the email is sent first (to EMAIL_DEV_OVERRIDE_TO when set). Mail not
//         configured, turned off or blocked: 503, nothing saved. A failed send: 502, saved as PENDING with the reason.
//         Without `email` the answer is only recorded.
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

    // Safeguard: real defendants get email only when EMAIL_ALLOW_REAL_RECIPIENTS=true, which is set only where the app is live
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
  // Every offense is decided (the certificate is not a notification)
  const decided = standing === 'COMPLETED' || standing === 'AWAITING_CERTIFICATE'

  // The defendant is told once, when no offense in any linked request is still Submitted or Under review (deriveStatus ranks those first)
  const fits =
    kind === 'CANCELLED' ? standing === 'CANCELLED' :
    kind === 'DRIVING_SCHOOL' ? !group && request.requestType === 'DRIVING_SCHOOL' && decided :
    kind === 'CERTIFICATE' ? standing === 'COMPLETED' && offenses.some(offense => offense.offenseType === 'DRIVING_SCHOOL' && !!offense.certificateApprovedAt) :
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
    const subject = email!.subject!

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
  } as Types.NotificationInterface) as Types.NotificationRecord

  res.status(201).json({ success: true, data: notification })
})
