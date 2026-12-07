import { randomUUID } from 'crypto'
import { Op } from 'sequelize'
import asyncHandler from '@/middleware/async'
import { ErrorResponse } from '@/utils/errorResponse'
import { isCalendarDate } from './dates'
import { signRequesterToken } from '@/utils/requesterToken'
import { newPublicNumber, resolveRequest, offensesOf } from '@/utils/requestGroup'
import detectFileType from '@/utils/detectFileType'
import cleanFileName from '@/utils/cleanFileName'
import { sequelize, Requester, RequestGroup, Offense, Approval, Attachment } from '@/models/traffic-citation'
import { sendAttachment } from './attachment'

// Types
import { Request, Response, NextFunction } from 'express'
import { Model } from 'sequelize'
import * as Types from '@/models/traffic-citation/types'

type RequesterRecord = Model<Types.RequesterInterface> & Types.RequesterInterface
type OffenseRecord = Model<Types.OffenseInterface> & Types.OffenseInterface
type AttachmentRecord = Model<Types.AttachmentInterface> & Types.AttachmentInterface

const OPEN_FOR_PROOF: Types.Outcome[] = ['SUBMITTED', 'UNDER_REVIEW', 'MORE_INFO']

// A defendant can replace a certificate that was not what the court needed, but not without limit
const MAX_CERTIFICATE_FILES = 5

// The defendant's own proof, plus the court's letters that were shared with them (staff uploads are internal otherwise)
const visibleToRequester = (parentIds: string[]) => ({
  parentId: { [Op.in]: parentIds },
  [Op.or]: [{ isInternal: { [Op.or]: [false, null] } }, { sharedWithRequester: true }]
})

const digits = (value: string) => value.replace(/\D/g, '')

const normalizePhone = (value: string) => {
  const d = digits(value)

  return d.length === 11 && d.startsWith('1') ? d.slice(1) : d
}

// BOTH is the combined flow: a driving school request and a correctable request, made together and linked in one group
type CreateBody = Omit<Types.RequesterCreateInterface, 'requestType'> & { requestType: Types.RequestType | 'BOTH', offenses?: Types.OffenseType[] }

//@desc    Initial public submission. Creates the request and its offenses; returns a short-lived token and the offense uuids so proof can be uploaded.
//@route   POST /api/v2/legal/traffic-citation/public/request
//@access  Public (rate limited)
export const createRequest = asyncHandler(async (req: Request<{}, {}, CreateBody>, res: Response, next: NextFunction) => {
  const { requestType, firstName, lastName, email, phone, citationNumber, licenseNumber, licenseState, dob, courtDate, spanish, offenses } = req.body

  if(!citationNumber && !(licenseNumber && licenseState && dob)) {
    return next(new ErrorResponse('A citation number, or a license number, state and date of birth, is required', 400))
  }

  // The court date is optional (the person may not know it); when given it must be a real date
  if(courtDate && !isCalendarDate(courtDate)) {
    return next(new ErrorResponse('The court date must be a valid date (YYYY-MM-DD)', 400))
  }

  if(requestType === 'BOTH' && (!Array.isArray(offenses) || offenses.length === 0 || offenses.includes('DRIVING_SCHOOL'))) {
    return next(new ErrorResponse('Choose at least one correctable offense to go with the driving school request', 400))
  }

  const contact = { firstName, lastName, email, phone, citationNumber, licenseNumber, licenseState, dob, courtDate: courtDate || null, spanish: spanish === true }

  // One request per kind. The combined flow makes both, linked in a group, from the one set of personal details.
  const plan: Array<{ requestType: Types.RequestType, offenseTypes: Types.OffenseType[] }> =
    requestType === 'BOTH' ? [{ requestType: 'DRIVING_SCHOOL', offenseTypes: ['DRIVING_SCHOOL'] }, { requestType: 'CORRECTABLE', offenseTypes: offenses! }] :
    requestType === 'DRIVING_SCHOOL' ? [{ requestType, offenseTypes: ['DRIVING_SCHOOL'] }] :
    [{ requestType, offenseTypes: offenses! }]

  const requestNumbers: string[] = []
  for(const _ of plan) requestNumbers.push(await newPublicNumber())
  const groupNumber = requestType === 'BOTH' ? await newPublicNumber() : null

  const uuids = plan.map(() => randomUUID())
  const groupUuid = groupNumber ? randomUUID() : null

  const created = await sequelize.transaction(async (transaction) => {
    if(groupNumber) {
      await RequestGroup.create({ uuid: groupUuid!, groupNumber, primaryId: uuids[0], createdBy: null, updatedBy: null } as Types.RequestGroupInterface, { transaction })
    }

    const requesters: RequesterRecord[] = []
    const allOffenses: OffenseRecord[] = []

    for(const [index, part] of plan.entries()) {
      const requester = await Requester.create({
        uuid: uuids[index], requestNumber: requestNumbers[index], requestType: part.requestType, groupId: groupUuid, ...contact
      } as Types.RequesterInterface, { transaction }) as RequesterRecord

      requesters.push(requester)

      for(const offenseType of part.offenseTypes) {
        allOffenses.push(await Offense.create({ parentId: requester.uuid, offenseType, outcome: 'SUBMITTED' } as Types.OffenseInterface, { transaction }) as OffenseRecord)
      }
    }

    return { requesters, offenses: allOffenses }
  })

  const first = created.requesters[0]

  res.status(201).json({
    success: true,
    data: {
      uuid: first.uuid,
      requestNumber: first.requestNumber,
      groupNumber,
      token: signRequesterToken(first.uuid),
      offenses: created.offenses.map(({ uuid, offenseType }) => ({ uuid, offenseType }))
    }
  })
})

//@desc    The defendant proves it is their request by confirming email and phone; returns a short-lived token
//@route   POST /api/v2/legal/traffic-citation/public/request/:id/verify   (:id is the request number, or the uuid)
//@access  Public (rate limited per IP and per request)
export const verifyRequest = asyncHandler(async (req: Request<{ id: string }, {}, { email: string, phone: string }>, res: Response, next: NextFunction) => {
  const { email, phone } = req.body

  // The link carries a request number or a group number (2026-K7M2); a uuid still works so older links keep working
  const found = await resolveRequest(req.params.id)

  // Any request in a linked group may be confirmed with its own email and phone
  const member = found?.members.find(candidate =>
    candidate.email.trim().toLowerCase() === email.trim().toLowerCase() &&
    normalizePhone(candidate.phone) === normalizePhone(phone))

  if(!member) {
    return next(new ErrorResponse('Those details do not match this request', 401))
  }

  res.status(200).json({ success: true, data: { token: signRequesterToken(member.uuid) } })
})

//@desc    The defendant's own request: offenses with outcomes, amounts, the More info note and files. No license, DOB, phone or staff identities.
//@route   GET /api/v2/legal/traffic-citation/public/me
//@access  Requester token
export const getMe = asyncHandler(async (req: Request, res: Response) => {
  const { requester, group, members } = req.requesterGroup!
  const primary = members.find(member => member.uuid === group?.primaryId) ?? requester

  const [offenses, attachments] = await Promise.all([
    offensesOf(members),
    Attachment.findAll({ where: visibleToRequester(members.map(member => member.uuid)), order: [['createdAt', 'asc']] }) as Promise<AttachmentRecord[]>
  ])

  const types = new Set(members.map(member => member.requestType))

  res.status(200).json({
    success: true,
    data: {
      uuid: requester.uuid,
      requestNumber: group?.groupNumber ?? requester.requestNumber,
      requestType: types.size > 1 ? 'BOTH' : requester.requestType,
      firstName: primary.firstName,
      lastName: primary.lastName,
      citationNumber: primary.citationNumber,
      dueDate: group ? group.dueDate : requester.dueDate,
      createdAt: members[0].createdAt,
      offenses: offenses.map(offense => ({
        uuid: offense.uuid,
        offenseType: offense.offenseType,
        outcome: offense.outcome,
        amount: offense.amount,
        staffNote: offense.outcome === 'MORE_INFO' ? offense.staffNote : null,
        certificateReceivedAt: offense.offenseType === 'DRIVING_SCHOOL' ? offense.certificateReceivedAt : null,
        attachments: attachments
          .filter(attachment => attachment.offenseUuid === offense.uuid)
          .map(({ uuid, fileName, fileSize, createdAt, isInternal, kind }) => ({ uuid, fileName, fileSize, createdAt, fromCourt: !!isInternal, kind }))
      }))
    }
  })
})

//@desc    List the requester's non-internal attachments (without file contents)
//@route   GET /api/v2/legal/traffic-citation/public/attachment
//@access  Requester token
export const getAttachments = asyncHandler(async (req: Request, res: Response) => {
  const attachments = await Attachment.findAll({
    where: visibleToRequester(req.requesterGroup!.members.map(member => member.uuid)),
    order: [['createdAt', 'asc']]
  }) as AttachmentRecord[]

  res.status(200).json({
    success: true,
    data: attachments.map(({ uuid, offenseUuid, fileName, contentType, fileSize, createdAt, isInternal, kind }) => ({ uuid, offenseUuid, fileName, contentType, fileSize, createdAt, fromCourt: !!isInternal, kind }))
  })
})

//@desc    Download one of the requester's non-internal attachments
//@route   GET /api/v2/legal/traffic-citation/public/attachment/:uuid/download
//@access  Requester token
export const downloadAttachment = asyncHandler(async (req: Request<{ uuid: string }>, res: Response, next: NextFunction) => {
  const attachment = await Attachment.unscoped().findOne({
    where: { ...visibleToRequester(req.requesterGroup!.members.map(member => member.uuid)), uuid: req.params.uuid }
  }) as AttachmentRecord | null

  if(!attachment) {
    return next(new ErrorResponse(`Unable to return attachment by uuid ${ req.params.uuid }`, 404))
  }

  sendAttachment(res, attachment)
})

//@desc    Upload proof for one of the requester's offenses (multipart: file field "attachment", optional caption)
//@route   POST /api/v2/legal/traffic-citation/public/offense/:uuid/attachment
//@access  Requester token
export const createAttachment = asyncHandler(async (req: Request<{ uuid: string }, {}, { caption?: string }>, res: Response, next: NextFunction) => {
  const requester = req.requester!
  const file = req.file!

  const memberIds = req.requesterGroup!.members.map(member => member.uuid)

  const offense = await Offense.findOne({ where: { uuid: req.params.uuid, parentId: { [Op.in]: memberIds } } }) as OffenseRecord | null

  if(!offense) {
    return next(new ErrorResponse('That offense does not belong to your request', 404))
  }

  if(!OPEN_FOR_PROOF.includes(offense.outcome)) {
    return next(new ErrorResponse('This offense has already been decided', 409))
  }

  const latestDecision = await Approval.findOne({ 
    where: { parentId: offense.uuid }, 
    order: [['createdAt', 'desc']] }) as (Model<Types.ApprovalInterface> & Types.ApprovalInterface) | null

  const alreadySent = await Attachment.count({
    where: {
      offenseUuid: offense.uuid,
      isInternal: { [Op.or]: [false, null] }, // files the court sent never count against the defendant's one file
      kind: null, // nor does a certificate of completion
      ...(latestDecision && { createdAt: { [Op.gt]: latestDecision.createdAt } })
    }
  })

  if(alreadySent >= 1) {
    return next(new ErrorResponse('This offense already has a file. You can send another only if the court asks for more information.', 409))
  }

  const email = requester.email.toLowerCase()

  const fileType = detectFileType(file.buffer)!

  const created = await sequelize.transaction(async (transaction) => {
    const attachment = await Attachment.create({
      parentId: requester.uuid,
      offenseUuid: offense.uuid,
      fileName: cleanFileName(file.originalname, 'proof'),
      contentType: fileType.mime,
      fileSize: file.size,
      attachment: file.buffer,
      caption: req.body.caption ?? null,
      isInternal: false,
      createdBy: email,
      updatedBy: email
    } as Types.AttachmentInterface, { transaction }) as AttachmentRecord

    if(offense.outcome === 'MORE_INFO') {
      await offense.update({ outcome: 'SUBMITTED', updatedBy: email }, { transaction })
    }

    return attachment
  })

  res.status(201).json({
    success: true,
    data: { uuid: created.uuid, offenseUuid: offense.uuid, fileName: created.fileName, fileSize: created.fileSize }
  })
})

//@desc    Return the driving school Certificate of Completion (multipart: file field "attachment"). Only once the driving school
//         request is approved and until staff confirm the certificate; a new upload adds a file, and staff see the newest first.
//@route   POST /api/v2/legal/traffic-citation/public/offense/:uuid/certificate
//@access  Requester token
export const createCertificate = asyncHandler(async (req: Request<{ uuid: string }>, res: Response, next: NextFunction) => {
  const requester = req.requester!
  const file = req.file!

  const memberIds = req.requesterGroup!.members.map(member => member.uuid)

  const offense = await Offense.findOne({ where: { uuid: req.params.uuid, parentId: { [Op.in]: memberIds }, offenseType: 'DRIVING_SCHOOL' } }) as OffenseRecord | null

  if(!offense) {
    return next(new ErrorResponse('That driving school request does not belong to you', 404))
  }

  if(offense.outcome !== 'APPROVED') {
    return next(new ErrorResponse('Your driving school request has not been approved', 409))
  }

  if(offense.certificateReceivedAt) {
    return next(new ErrorResponse('The court has already received your certificate', 409))
  }

  const sent = await Attachment.count({ where: { offenseUuid: offense.uuid, kind: 'CERTIFICATE' } })

  if(sent >= MAX_CERTIFICATE_FILES) {
    return next(new ErrorResponse('You have sent several files already. Please call the court.', 409))
  }

  const email = requester.email.toLowerCase()

  const fileType = detectFileType(file.buffer)!

  const created = await Attachment.create({
    parentId: offense.parentId,
    offenseUuid: offense.uuid,
    fileName: cleanFileName(file.originalname, 'certificate'),
    contentType: fileType.mime,
    fileSize: file.size,
    attachment: file.buffer,
    caption: null,
    isInternal: false,
    kind: 'CERTIFICATE',
    createdBy: email,
    updatedBy: email
  } as Types.AttachmentInterface) as AttachmentRecord

  // The decision history shows each file the defendant sent
  await Approval.create({ parentId: offense.uuid, outcome: 'CERTIFICATE_UPLOADED', amount: null, comment: created.fileName, createdBy: email } as unknown as Types.ApprovalInterface)

  res.status(201).json({
    success: true,
    data: { uuid: created.uuid, offenseUuid: offense.uuid, fileName: created.fileName, fileSize: created.fileSize }
  })
})
