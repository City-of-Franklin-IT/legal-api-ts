import { Op } from 'sequelize'
import asyncHandler from '@/middleware/async'
import { ErrorResponse } from '@/utils/errorResponse'
import editorTracking from '@/utils/editorTracking'
import { sequelize, Requester, Offense, Approval, Attachment, Notification } from '@/models/traffic-citation'

// Types
import { Request, Response, NextFunction } from 'express'
import { Model } from 'sequelize'
import { ControllerResponse } from '@/controllers/types'
import * as Types from '@/models/traffic-citation/types'
import { isRequestNumber, normalizeRequestNumber } from '@/utils/requestNumber'

type RequesterRecord = Model<Types.RequesterInterface> & Types.RequesterInterface
type OffenseRecord = Model<Types.OffenseInterface> & Types.OffenseInterface

const defendantReplied = (offenses: Array<{ outcome: Types.Outcome, Approvals: Array<{ outcome: Types.Outcome }> }>): boolean =>
  offenses.some(offense => offense.outcome === 'SUBMITTED' && offense.Approvals.slice(-1)[0]?.outcome === 'MORE_INFO')

export type RequestStatus = 'SUBMITTED' | 'UNDER_REVIEW' | 'MORE_INFO' | 'COMPLETED' | 'CANCELLED'

// Anything still waiting on staff comes first (Under review once staff have started on any part, Submitted before that),
// then anything waiting on the defendant. A request is Cancelled only when every offense is (cancelling is for the whole request).
export const deriveStatus = (offenses: Array<Pick<Types.OffenseInterface, 'outcome'>>): RequestStatus => {
  if(offenses.length > 0 && offenses.every(offense => offense.outcome === 'CANCELLED')) return 'CANCELLED'
  if(offenses.some(offense => offense.outcome === 'UNDER_REVIEW')) return 'UNDER_REVIEW'
  if(offenses.some(offense => offense.outcome === 'SUBMITTED')) return 'SUBMITTED'
  if(offenses.some(offense => offense.outcome === 'MORE_INFO')) return 'MORE_INFO'

  return 'COMPLETED'
}

// A cancelled request is out of play, so it is neither flagged as a possible duplicate nor counted as one for another request
const isCancelled = (offenses: Array<Pick<Types.OffenseInterface, 'outcome'>>): boolean => deriveStatus(offenses) === 'CANCELLED'

type MatchFields = Pick<Types.RequesterInterface, 'uuid' | 'citationNumber' | 'licenseState' | 'licenseNumber'>

const clean = (value: string | null | undefined) => (value ?? '').trim().toLowerCase()

const same = (a: string | null | undefined, b: string | null | undefined) => !!clean(a) && clean(a) === clean(b)

const isDuplicateOf = (a: MatchFields, b: MatchFields) => {
  if(a.uuid === b.uuid) return false

  const sameCitation = same(a.citationNumber, b.citationNumber)
  const sameLicense = same(a.licenseNumber, b.licenseNumber) && clean(a.licenseState) === clean(b.licenseState)

  return sameCitation || sameLicense
}

//@desc    Staff queue: requests with their derived status and duplicate flag (no license, DOB or phone). Cancelled requests are never flagged or counted as duplicates.
//@route   GET /api/v2/legal/traffic-citation/request?searchValue=&requestType=&status=
//@access  citation.admin
export const getRequests = asyncHandler(async (req: Request<{}, {}, {}, { searchValue?: string, requestType?: string, status?: string }>, res: Response) => {
  const { searchValue, requestType, status } = req.query

  const search = `%${ searchValue ?? '' }%`

  const where = {
    ...(requestType && { requestType }),
    ...(searchValue && {
      [Op.or]: [
        { firstName: { [Op.like]: search } },
        { lastName: { [Op.like]: search } },
        { email: { [Op.like]: search } },
        { citationNumber: { [Op.like]: search } },
        { requestNumber: { [Op.like]: search } }
      ]
    })
  }

  const requests = await Requester.findAll({
    where,
    attributes: ['uuid', 'requestNumber', 'requestType', 'firstName', 'lastName', 'email', 'citationNumber', 'licenseState', 'licenseNumber', 'courtDate', 'createdAt'],
    include: [
      { model: Offense, attributes: ['offenseType', 'outcome'], include: [{ model: Approval, attributes: ['outcome'] }] }
    ],
    order: [['createdAt', 'desc'], [Offense, Approval, 'createdAt', 'asc']]
  }) as Array<RequesterRecord & { Offenses: Array<OffenseRecord & { Approvals: Array<{ outcome: Types.Outcome }> }> }>

  // Duplicates are checked against every request, not just the filtered ones
  const everyone = await Requester.findAll({
    attributes: ['uuid', 'citationNumber', 'licenseState', 'licenseNumber'],
    include: [{ model: Offense, attributes: ['outcome'] }]
  }) as Array<RequesterRecord & { Offenses: OffenseRecord[] }>

  const data = requests
    .map(request => ({
      uuid: request.uuid,
      requestNumber: request.requestNumber,
      requestType: request.requestType,
      firstName: request.firstName,
      lastName: request.lastName,
      email: request.email,
      citationNumber: request.citationNumber,
      courtDate: request.courtDate,
      createdAt: request.createdAt,
      status: deriveStatus(request.Offenses),
      offenses: request.Offenses.map(({ offenseType, outcome }) => ({ offenseType, outcome })),
      duplicate: !isCancelled(request.Offenses) && everyone.some(other => !isCancelled(other.Offenses) && isDuplicateOf(request, other)),
      replied: defendantReplied(request.Offenses)
    }))
    .filter(request => !status || request.status === status)

  res.status(200).json({ success: true, data })
})

//@desc    Staff review: full request, offenses with decision history, attachment metadata, possible duplicates
//@route   GET /api/v2/legal/traffic-citation/request/:uuid  (the id can also be the request number, 2026-K7M2)
//@access  citation.admin
export const getRequest = asyncHandler(async (req: Request<{ uuid: string }>, res: Response, next: NextFunction) => {
  const request = await Requester.findOne({
    where: isRequestNumber(req.params.uuid) ? { requestNumber: normalizeRequestNumber(req.params.uuid) } : { uuid: req.params.uuid },
    order: [[Offense, 'id', 'asc'], [Offense, Approval, 'createdAt', 'asc'], [Attachment, 'createdAt', 'asc'], [Notification, 'id', 'asc']],
    include: [
      { model: Offense, include: [{ model: Approval }] },
      { model: Attachment, attributes: { exclude: ['attachment'] } },
      { model: Notification }
    ]
  }) as (RequesterRecord & { Offenses: OffenseRecord[] }) | null

  if(!request) {
    return next(new ErrorResponse(`Unable to return request by uuid ${ req.params.uuid }`, 404))
  }

  const others = await Requester.findAll({
    where: { uuid: { [Op.ne]: request.uuid } },
    attributes: ['uuid', 'requestNumber', 'requestType', 'citationNumber', 'licenseState', 'licenseNumber', 'createdAt'],
    include: [{ model: Offense, attributes: ['outcome'] }],
    order: [['createdAt', 'desc']]
  }) as Array<RequesterRecord & { Offenses: OffenseRecord[] }>

  const duplicates = (isCancelled(request.Offenses) ? [] : others)
    .filter(other => !isCancelled(other.Offenses) && isDuplicateOf(request, other))
    .map(other => ({ uuid: other.uuid, requestNumber: other.requestNumber, requestType: other.requestType, createdAt: other.createdAt, status: deriveStatus(other.Offenses) }))

  res.status(200).json({ success: true, data: { request, duplicates } })
})

//@desc    Set (or clear with null) the one payable-by date for the whole request
//@route   PUT /api/v2/legal/traffic-citation/request/:uuid/due-date
//@access  citation.admin
export const setDueDate = asyncHandler(async (req: Request<{ uuid: string }, {}, { dueDate?: string | null }>, res: Response<ControllerResponse & { data: { dueDate: string | null } }>, next: NextFunction) => {
  const dueDate = req.body.dueDate

  const request = await Requester.findOne({ where: { uuid: req.params.uuid } }) as RequesterRecord | null

  if(!request) {
    return next(new ErrorResponse(`Unable to update request by uuid ${ req.params.uuid }`, 404))
  }

  await request.update({ dueDate })

  res.status(200).json({ success: true, data: { dueDate: request.dueDate } })
})

//@desc    Cancel the whole request: every offense that is not already cancelled gets a CANCELLED decision (a history row each),
//         all in one transaction. Cancelling clears the amount and the More info note on the offense, the history keeps them.
//@route   POST /api/v2/legal/traffic-citation/request/:uuid/cancel
//@access  citation.admin
export const cancelRequest = asyncHandler(async (req: Request<{ uuid: string }>, res: Response<ControllerResponse & { data: { status: RequestStatus } }>, next: NextFunction) => {
  const request = await Requester.findOne({ where: { uuid: req.params.uuid } }) as RequesterRecord | null

  if(!request) {
    return next(new ErrorResponse(`Unable to find request by uuid ${ req.params.uuid }`, 404))
  }

  const offenses = await Offense.findAll({ where: { parentId: request.uuid } }) as OffenseRecord[]
  const { updatedBy } = editorTracking(req)

  await sequelize.transaction(async (transaction) => {
    for(const offense of offenses.filter(offense => offense.outcome !== 'CANCELLED')) {
      await Approval.create({ parentId: offense.uuid, outcome: 'CANCELLED', amount: null, comment: null, createdBy: updatedBy } as Types.ApprovalInterface, { transaction })
      await offense.update({ outcome: 'CANCELLED', amount: null, staffNote: null, updatedBy }, { transaction })
    }
  })

  res.status(200).json({ success: true, data: { status: 'CANCELLED' } })
})

//@desc    Reopen a cancelled request: every cancelled offense goes back to SUBMITTED (a history row each), in one transaction
//@route   POST /api/v2/legal/traffic-citation/request/:uuid/reopen
//@access  citation.admin
export const reopenRequest = asyncHandler(async (req: Request<{ uuid: string }>, res: Response<ControllerResponse & { data: { status: RequestStatus } }>, next: NextFunction) => {
  const request = await Requester.findOne({ where: { uuid: req.params.uuid } }) as RequesterRecord | null

  if(!request) {
    return next(new ErrorResponse(`Unable to find request by uuid ${ req.params.uuid }`, 404))
  }

  const offenses = await Offense.findAll({ where: { parentId: request.uuid } }) as OffenseRecord[]
  const cancelled = offenses.filter(offense => offense.outcome === 'CANCELLED')

  if(cancelled.length === 0) {
    return next(new ErrorResponse('This request is not cancelled', 409))
  }

  const { updatedBy } = editorTracking(req)

  await sequelize.transaction(async (transaction) => {
    for(const offense of cancelled) {
      await Approval.create({ parentId: offense.uuid, outcome: 'SUBMITTED', amount: null, comment: null, createdBy: updatedBy } as Types.ApprovalInterface, { transaction })
      await offense.update({ outcome: 'SUBMITTED', updatedBy }, { transaction })
    }
  })

  res.status(200).json({ success: true, data: { status: 'SUBMITTED' } })
})
