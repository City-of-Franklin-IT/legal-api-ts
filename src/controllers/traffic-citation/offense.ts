import asyncHandler from '@/middleware/async'
import { ErrorResponse } from '@/utils/errorResponse'
import editorTracking from '@/utils/editorTracking'
import detectFileType from '@/utils/detectFileType'
import cleanFileName from '@/utils/cleanFileName'
import { isCalendarDate } from './dates'
import { sequelize, Requester, RequestGroup, Offense, Approval, Attachment } from '@/models/traffic-citation'

// Types
import { Request, Response, NextFunction } from 'express'
import { Model } from 'sequelize'
import { ControllerResponse } from '@/controllers/types'
import * as Types from '@/models/traffic-citation/types'

type OffenseRecord = Model<Types.OffenseInterface> & Types.OffenseInterface

const CORRECTABLE_OUTCOMES: Types.Outcome[] = ['APPROVED', 'NOT_APPROVED', 'MORE_INFO']

const allowedOutcomes = (offenseType: Types.OffenseType): Types.Outcome[] => {
  if(offenseType === 'DRIVING_SCHOOL') return ['SUBMITTED', 'UNDER_REVIEW', 'APPROVED', 'NOT_APPROVED_HISTORY', 'NOT_APPROVED_CHARGE']
  if(offenseType === 'REGISTRATION') return ['SUBMITTED', 'UNDER_REVIEW', ...CORRECTABLE_OUTCOMES, 'REDUCED']

  return ['SUBMITTED', 'UNDER_REVIEW', ...CORRECTABLE_OUTCOMES]
}

const OWES_MONEY: Types.Outcome[] = ['NOT_APPROVED', 'REDUCED']

type DecisionBody = { outcome?: Types.Outcome, amount?: number | string | null, comment?: string | null, dueDate?: string | null, citationNumber?: string | null }

// A driving school approval carries what goes into the approval email: court fees owed (they join the total, so an amount is
// always given, $0 included), the date (the driving school deadline and the date the fees are due) and the citation number
const isDrivingSchoolApproval = (offenseType: Types.OffenseType, outcome: Types.Outcome) => offenseType === 'DRIVING_SCHOOL' && outcome === 'APPROVED'

//@desc    Record a staff decision on one offense: appends a history row and updates the offense's current outcome.
//         A driving school approval also takes the court fees owed, the due date (saved as the request's payable-by date, or the
//         group's when linked) and the citation number (saved on the request), all in the same transaction as the decision.
//         A driving school decision may still carry a letter (multipart, file field "attachment"): it is stored as an
//         internal attachment (the defendant never sees it in the portal). The staff screen no longer sends one.
//@route   POST /api/v2/legal/traffic-citation/offense/:uuid/decision
//@access  citation.admin
export const createDecision = asyncHandler(async (req: Request<{ uuid: string }, {}, DecisionBody>, res: Response<ControllerResponse & { data: Types.OffenseInterface }>, next: NextFunction) => {
  const { outcome, amount, comment, dueDate, citationNumber } = req.body
  const file = req.file

  const offense = await Offense.findOne({ where: { uuid: req.params.uuid } }) as OffenseRecord | null

  if(!offense) {
    return next(new ErrorResponse(`Unable to find offense by uuid ${ req.params.uuid }`, 404))
  }

  if(offense.outcome === 'CANCELLED') {
    return next(new ErrorResponse('This request was cancelled. Reopen it before changing a decision', 409))
  }

  if(file && offense.offenseType !== 'DRIVING_SCHOOL') {
    return next(new ErrorResponse('A file can only be sent with a driving school decision', 400))
  }

  if(!outcome || !allowedOutcomes(offense.offenseType).includes(outcome)) {
    return next(new ErrorResponse(`Outcome is not allowed for a ${ offense.offenseType } offense`, 400))
  }

  let cleanAmount: number | null = null
  const approval = isDrivingSchoolApproval(offense.offenseType, outcome)

  if(approval) {
    const owed = amount === undefined || amount === null || amount === '' ? NaN : Number(amount)

    if(!Number.isFinite(owed) || owed < 0) {
      return next(new ErrorResponse('Court fees owed is required for an approval (enter 0 if none)', 400))
    }

    cleanAmount = owed
  } else if(OWES_MONEY.includes(outcome)) {
    if(amount === undefined || amount === null || amount === '') {
      return next(new ErrorResponse('An amount is required for this outcome', 400))
    }

    cleanAmount = Number(amount)
  }

  const cleanComment = comment?.trim() || null

  const cleanCitation = citationNumber?.trim() || null

  if(approval) {
    if(!dueDate || !isCalendarDate(dueDate)) {
      return next(new ErrorResponse('A due date (YYYY-MM-DD) is required for an approval', 400))
    }

    if(!cleanCitation || cleanCitation.length > 20) {
      return next(new ErrorResponse('A citation number (up to 20 characters) is required for an approval', 400))
    }
  }

  if(outcome === 'MORE_INFO' && !cleanComment) {
    return next(new ErrorResponse('A note to the defendant is required for More info needed', 400))
  }

  const { updatedBy } = editorTracking(req)

  await sequelize.transaction(async (transaction) => {
    await Approval.create({
      parentId: offense.uuid,
      outcome,
      amount: cleanAmount,
      comment: cleanComment,
      createdBy: updatedBy
    } as Types.ApprovalInterface, { transaction })

    await offense.update({
      outcome,
      amount: cleanAmount,
      staffNote: outcome === 'MORE_INFO' ? cleanComment : null,
      // Leaving Approved takes back the confirmed certificate; approving again (new fees, say) keeps it
      ...(offense.offenseType === 'DRIVING_SCHOOL' && outcome !== 'APPROVED' ? { certificateReceivedAt: null, certificateReceivedBy: null, certificateApprovedAt: null, certificateApprovedBy: null } : {}),
      updatedBy
    }, { transaction })

    if(approval) {
      const requester = await Requester.findOne({ where: { uuid: offense.parentId }, transaction }) as (Model<Types.RequesterInterface> & Types.RequesterInterface) | null

      if(requester) {
        // One payable-by date: a linked group has its own, which covers every request in it
        if(requester.groupId) {
          await RequestGroup.update({ dueDate, updatedBy }, { where: { uuid: requester.groupId }, transaction })
        }

        await requester.update({ citationNumber: cleanCitation, ...(requester.groupId ? {} : { dueDate }) }, { transaction })
      }
    }

    if(file) {
      const fileType = detectFileType(file.buffer)!

      await Attachment.create({
        parentId: offense.parentId,
        offenseUuid: offense.uuid,
        fileName: cleanFileName(file.originalname, 'document'),
        contentType: fileType.mime,
        fileSize: file.size,
        attachment: file.buffer,
        caption: cleanComment,
        isInternal: true,
        createdBy: updatedBy,
        updatedBy
      } as Types.AttachmentInterface, { transaction })
    }
  })

  res.status(201).json({ success: true, data: offense })
})

//@desc    Confirm (or take back) that the driving school Certificate of Completion was received. Staff can confirm without an
//         upload: the court also takes certificates by hand, fax, email and mail. Body: { received?: boolean }, default true.
//@route   POST /api/v2/legal/traffic-citation/offense/:uuid/certificate
//@access  citation.admin
export const setCertificateReceived = asyncHandler(async (req: Request<{ uuid: string }, {}, { received?: boolean }>, res: Response<ControllerResponse & { data: Types.OffenseInterface }>, next: NextFunction) => {
  const offense = await Offense.findOne({ where: { uuid: req.params.uuid } }) as OffenseRecord | null

  if(!offense) {
    return next(new ErrorResponse(`Unable to find offense by uuid ${ req.params.uuid }`, 404))
  }

  if(offense.offenseType !== 'DRIVING_SCHOOL') {
    return next(new ErrorResponse('Only a driving school request has a certificate', 400))
  }

  if(offense.outcome !== 'APPROVED') {
    return next(new ErrorResponse('The driving school request must be approved first', 409))
  }

  const received = req.body.received !== false
  const { updatedBy } = editorTracking(req)

  const changed = received !== !!offense.certificateReceivedAt

  await sequelize.transaction(async (transaction) => {
    await offense.update({
      certificateReceivedAt: received ? new Date() : null,
      certificateReceivedBy: received ? updatedBy : null,
      // Taking back "received" also takes back the approval that rested on it
      ...(received ? {} : { certificateApprovedAt: null, certificateApprovedBy: null }),
      updatedBy
    }, { transaction })

    // The history keeps who confirmed (or took back) the certificate and when; confirming twice adds nothing
    if(changed) {
      await Approval.create({ parentId: offense.uuid, outcome: received ? 'CERTIFICATE_RECEIVED' : 'CERTIFICATE_UNDONE', amount: null, comment: null, createdBy: updatedBy } as unknown as Types.ApprovalInterface, { transaction })
    }
  })

  res.status(200).json({ success: true, data: offense })
})

//@desc    The court approves (or takes back approval of) the driving school Certificate of Completion after reviewing it. Approving
//         also marks it received. Body: { approved?: boolean }, default true. Telling the defendant is a separate answer (a notification).
//@route   POST /api/v2/legal/traffic-citation/offense/:uuid/certificate/approval
//@access  citation.admin
export const setCertificateApproved = asyncHandler(async (req: Request<{ uuid: string }, {}, { approved?: boolean }>, res: Response<ControllerResponse & { data: Types.OffenseInterface }>, next: NextFunction) => {
  const offense = await Offense.findOne({ where: { uuid: req.params.uuid } }) as OffenseRecord | null

  if(!offense) {
    return next(new ErrorResponse(`Unable to find offense by uuid ${ req.params.uuid }`, 404))
  }

  if(offense.offenseType !== 'DRIVING_SCHOOL') {
    return next(new ErrorResponse('Only a driving school request has a certificate', 400))
  }

  if(offense.outcome !== 'APPROVED') {
    return next(new ErrorResponse('The driving school request must be approved first', 409))
  }

  const approved = req.body.approved !== false
  const { updatedBy } = editorTracking(req)
  const changed = approved !== !!offense.certificateApprovedAt
  const alsoReceived = approved && !offense.certificateReceivedAt

  await sequelize.transaction(async (transaction) => {
    await offense.update({
      certificateApprovedAt: approved ? new Date() : null,
      certificateApprovedBy: approved ? updatedBy : null,
      ...(alsoReceived ? { certificateReceivedAt: new Date(), certificateReceivedBy: updatedBy } : {}),
      updatedBy
    }, { transaction })

    if(alsoReceived) {
      await Approval.create({ parentId: offense.uuid, outcome: 'CERTIFICATE_RECEIVED', amount: null, comment: null, createdBy: updatedBy } as unknown as Types.ApprovalInterface, { transaction })
    }

    if(changed) {
      await Approval.create({ parentId: offense.uuid, outcome: approved ? 'CERTIFICATE_APPROVED' : 'CERTIFICATE_APPROVAL_UNDONE', amount: null, comment: null, createdBy: updatedBy } as unknown as Types.ApprovalInterface, { transaction })
    }
  })

  res.status(200).json({ success: true, data: offense })
})
