import { Op } from 'sequelize'
import asyncHandler from '@/middleware/async'
import { ErrorResponse } from '@/utils/errorResponse'
import editorTracking from '@/utils/editorTracking'
import { sequelize, Requester, RequestGroup, Offense, Approval, Attachment, Notification } from '@/models/traffic-citation'
import { resolveRequest, offensesOf, sameCitation, GroupRecord } from '@/utils/requestGroup'

// Types
import { Request, Response, NextFunction } from 'express'
import { Model } from 'sequelize'
import { ControllerResponse } from '@/controllers/types'
import * as Types from '@/models/traffic-citation/types'

type RequesterRecord = Model<Types.RequesterInterface> & Types.RequesterInterface
type OffenseRecord = Model<Types.OffenseInterface> & Types.OffenseInterface

const defendantReplied = (offenses: Array<{ outcome: Types.Outcome, Approvals: Array<{ outcome: Types.Outcome }> }>): boolean =>
  offenses.some(offense => offense.outcome === 'SUBMITTED' && offense.Approvals.filter(approval => !approval.outcome.startsWith('CERTIFICATE_')).slice(-1)[0]?.outcome === 'MORE_INFO')

export type RequestStatus = 'SUBMITTED' | 'UNDER_REVIEW' | 'MORE_INFO' | 'AWAITING_CERTIFICATE' | 'COMPLETED' | 'CANCELLED'

// Anything still waiting on staff comes first (Under review once staff have started on any part, Submitted before that),
// then anything waiting on the defendant (more information, then the driving school certificate of an approved driving school
// request). A request is Cancelled only when every offense is (cancelling is for the whole request).
export const deriveStatus = (offenses: Array<Pick<Types.OffenseInterface, 'outcome'> & Partial<Pick<Types.OffenseInterface, 'offenseType' | 'certificateApprovedAt'>>>): RequestStatus => {
  if(offenses.length > 0 && offenses.every(offense => offense.outcome === 'CANCELLED')) return 'CANCELLED'
  if(offenses.some(offense => offense.outcome === 'UNDER_REVIEW')) return 'UNDER_REVIEW'
  if(offenses.some(offense => offense.outcome === 'SUBMITTED')) return 'SUBMITTED'
  if(offenses.some(offense => offense.outcome === 'MORE_INFO')) return 'MORE_INFO'
  if(offenses.some(offense => offense.offenseType === 'DRIVING_SCHOOL' && offense.outcome === 'APPROVED' && !offense.certificateApprovedAt)) return 'AWAITING_CERTIFICATE'

  return 'COMPLETED'
}

// A cancelled request is out of play, so it is neither flagged as a possible duplicate nor counted as one for another request
const isCancelled = (offenses: Array<Pick<Types.OffenseInterface, 'outcome'>>): boolean => deriveStatus(offenses) === 'CANCELLED'

type MatchFields = Pick<Types.RequesterInterface, 'uuid' | 'groupId' | 'citationNumber' | 'licenseState' | 'licenseNumber'>

const clean = (value: string | null | undefined) => (value ?? '').trim().toLowerCase()

const same = (a: string | null | undefined, b: string | null | undefined) => !!clean(a) && clean(a) === clean(b)

const isDuplicateOf = (a: MatchFields, b: MatchFields) => {
  if(a.uuid === b.uuid) return false
  if(a.groupId && a.groupId === b.groupId) return false // linked requests share a citation on purpose

  const sameCitation = same(a.citationNumber, b.citationNumber)
  const sameLicense = same(a.licenseNumber, b.licenseNumber) && clean(a.licenseState) === clean(b.licenseState)

  return sameCitation || sameLicense
}

//@desc    Staff queue: one row per request, or per linked group (its status covers every offense in the group). Cancelled requests are never flagged or counted as duplicates.
//         A linked group's row carries the group's uuid and number and lists its member requests.
//@route   GET /api/v2/legal/traffic-citation/request?searchValue=&requestType=&status=
//@access  citation.admin
export const getRequests = asyncHandler(async (req: Request<{}, {}, {}, { searchValue?: string, requestType?: string, status?: string }>, res: Response) => {
  const { searchValue, requestType, status } = req.query

  const search = `%${ searchValue ?? '' }%`

  // A search hit on any request, or on a group's number, brings in the whole group
  let where = {}

  if(searchValue) {
    const groupHits = await RequestGroup.findAll({ where: { groupNumber: { [Op.like]: search } }, attributes: ['uuid'] }) as GroupRecord[]

    const hits = await Requester.findAll({
      where: {
        [Op.or]: [
          { firstName: { [Op.like]: search } },
          { lastName: { [Op.like]: search } },
          { email: { [Op.like]: search } },
          { citationNumber: { [Op.like]: search } },
          { requestNumber: { [Op.like]: search } },
          ...(groupHits.length > 0 ? [{ groupId: { [Op.in]: groupHits.map(group => group.uuid) } }] : [])
        ]
      },
      attributes: ['uuid', 'groupId']
    }) as RequesterRecord[]

    const groupIds = [...new Set(hits.map(hit => hit.groupId).filter((id): id is string => !!id))]

    where = { [Op.or]: [{ uuid: { [Op.in]: hits.map(hit => hit.uuid) } }, ...(groupIds.length > 0 ? [{ groupId: { [Op.in]: groupIds } }] : [])] }
  }

  const requests = await Requester.findAll({
    where,
    attributes: ['uuid', 'groupId', 'requestNumber', 'requestType', 'firstName', 'lastName', 'email', 'citationNumber', 'licenseState', 'licenseNumber', 'courtDate', 'spanish', 'createdAt'],
    include: [
      { model: Offense, attributes: ['offenseType', 'outcome', 'certificateReceivedAt', 'certificateApprovedAt'], include: [{ model: Approval, attributes: ['outcome'] }] }
    ],
    order: [['createdAt', 'desc'], [Offense, Approval, 'createdAt', 'asc']]
  }) as Array<RequesterRecord & { Offenses: Array<OffenseRecord & { Approvals: Array<{ outcome: Types.Outcome }> }> }>

  const groups = await RequestGroup.findAll({ where: { uuid: { [Op.in]: [...new Set(requests.map(request => request.groupId).filter((id): id is string => !!id))] } } }) as GroupRecord[]

  // Duplicates are checked against every request, not just the filtered ones
  const everyone = await Requester.findAll({
    attributes: ['uuid', 'groupId', 'citationNumber', 'licenseState', 'licenseNumber'],
    include: [{ model: Offense, attributes: ['outcome'] }]
  }) as Array<RequesterRecord & { Offenses: OffenseRecord[] }>

  const isDuplicate = (request: RequesterRecord & { Offenses: OffenseRecord[] }) =>
    !isCancelled(request.Offenses) && everyone.some(other => !isCancelled(other.Offenses) && isDuplicateOf(request, other))

  type Row = (typeof requests)[number]

  // One unit per ungrouped request, one per group (members stay newest first, as the query returns them)
  const units = new Map<string, Row[]>()
  requests.forEach(request => units.set(request.groupId ?? request.uuid, [...(units.get(request.groupId ?? request.uuid) ?? []), request]))

  const data = [...units.entries()]
    .map(([key, members]) => {
      const group = groups.find(candidate => candidate.uuid === key)
      const oldestFirst = [...members].reverse()
      const primary = members.find(member => member.uuid === group?.primaryId) ?? oldestFirst[0]
      const offenses = oldestFirst.flatMap(member => member.Offenses)
      const types = new Set(members.map(member => member.requestType))

      return {
        uuid: group?.uuid ?? primary.uuid,
        requestNumber: group?.groupNumber ?? primary.requestNumber,
        groupNumber: group?.groupNumber ?? null,
        requestType: types.size > 1 ? 'BOTH' : primary.requestType,
        members: group ? oldestFirst.map(({ uuid, requestNumber, requestType }) => ({ uuid, requestNumber, requestType })) : undefined,
        firstName: primary.firstName,
        lastName: primary.lastName,
        email: primary.email,
        citationNumber: primary.citationNumber,
        licenseNumber: primary.licenseNumber,
        licenseState: primary.licenseState,
        courtDate: primary.courtDate,
        spanish: !!primary.spanish,
        createdAt: oldestFirst[0].createdAt,
        status: deriveStatus(offenses),
        offenses: offenses.map(({ offenseType, outcome, certificateReceivedAt, certificateApprovedAt }) => ({ offenseType, outcome, certificateReceivedAt, certificateApprovedAt })),
        duplicate: members.some(member => isDuplicate(member)),
        replied: defendantReplied(offenses)
      }
    })
    .filter(row => !requestType || row.requestType === requestType || row.members?.some(member => member.requestType === requestType))
    .filter(row => !status || row.status === status)
    .sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt))

  res.status(200).json({ success: true, data })
})

//@desc    Staff review: the request (or, for a linked group, every request in it) with offenses and decision history,
//         attachment metadata, possible duplicates, and other requests that could be linked
//@route   GET /api/v2/legal/traffic-citation/request/:uuid  (the id can be a request number or a group number, 2026-K7M2, or a uuid)
//@access  citation.admin
export const getRequest = asyncHandler(async (req: Request<{ uuid: string }>, res: Response, next: NextFunction) => {
  const found = await resolveRequest(req.params.uuid)

  if(!found) {
    return next(new ErrorResponse(`Unable to return request by uuid ${ req.params.uuid }`, 404))
  }

  const memberIds = found.members.map(member => member.uuid)

  const members = await Requester.findAll({
    where: { uuid: { [Op.in]: memberIds } },
    order: [['id', 'asc'], [Offense, 'id', 'asc'], [Offense, Approval, 'createdAt', 'asc'], [Attachment, 'createdAt', 'asc'], [Notification, 'id', 'asc']],
    include: [
      { model: Offense, include: [{ model: Approval }] },
      { model: Attachment, attributes: { exclude: ['attachment'] } },
      { model: Notification }
    ]
  }) as Array<RequesterRecord & { Offenses: OffenseRecord[] }>

  const request = members.find(member => member.uuid === found.requester.uuid)!
  const allOffenses = members.flatMap(member => member.Offenses)

  const groupNotifications = found.group
    ? await Notification.findAll({ where: { groupId: found.group.uuid }, order: [['id', 'asc']] })
    : []

  const others = await Requester.findAll({
    where: { uuid: { [Op.notIn]: memberIds } },
    attributes: ['uuid', 'groupId', 'requestNumber', 'requestType', 'email', 'phone', 'citationNumber', 'licenseState', 'licenseNumber', 'createdAt'],
    include: [{ model: Offense, attributes: ['offenseType', 'outcome', 'certificateReceivedAt', 'certificateApprovedAt'] }],
    order: [['createdAt', 'desc']]
  }) as Array<RequesterRecord & { Offenses: OffenseRecord[] }>

  const active = isCancelled(allOffenses) ? [] : others.filter(other => !isCancelled(other.Offenses))

  const duplicates = active
    .filter(other => members.some(member => isDuplicateOf(member, other)))
    .map(other => ({ uuid: other.uuid, requestNumber: other.requestNumber, requestType: other.requestType, createdAt: other.createdAt, status: deriveStatus(other.Offenses) }))

  const phoneOf = (value: string) => value.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '')

  // Requests that may belong with this one: the same citation (these can be linked, unless both sides are already in a group)
  // or the same email and phone with a different citation (shown for information only, a link needs the same citation)
  const related = active
    .map(other => {
      const sameCitationAs = members.some(member => sameCitation(member, other))
      const sameContact = members.some(member => clean(member.email) === clean(other.email) && phoneOf(member.phone) === phoneOf(other.phone))

      return { other, sameCitationAs, sameContact }
    })
    .filter(({ sameCitationAs, sameContact }) => sameCitationAs || sameContact)
    .map(({ other, sameCitationAs, sameContact }) => ({
      uuid: other.uuid,
      requestNumber: other.requestNumber,
      requestType: other.requestType,
      createdAt: other.createdAt,
      status: deriveStatus(other.Offenses),
      inGroup: !!other.groupId,
      sameCitation: sameCitationAs,
      sameContact,
      linkable: sameCitationAs && !(found.group && other.groupId)
    }))

  res.status(200).json({
    success: true,
    data: {
      request,
      members,
      group: found.group && { ...found.group.toJSON(), notifications: groupNotifications },
      duplicates,
      related
    }
  })
})

//@desc    Set (or clear with null) the one payable-by date for the whole request
//@route   PUT /api/v2/legal/traffic-citation/request/:uuid/due-date
//@access  citation.admin
export const setDueDate = asyncHandler(async (req: Request<{ uuid: string }, {}, { dueDate?: string | null }>, res: Response<ControllerResponse & { data: { dueDate: string | null } }>, next: NextFunction) => {
  const dueDate = req.body.dueDate

  const found = await resolveRequest(req.params.uuid)

  if(!found) {
    return next(new ErrorResponse(`Unable to update request by uuid ${ req.params.uuid }`, 404))
  }

  // A linked group has one payable-by date for everything it owes
  if(found.group) {
    await found.group.update({ dueDate, updatedBy: editorTracking(req).updatedBy })

    return res.status(200).json({ success: true, data: { dueDate: found.group.dueDate } })
  }

  await found.requester.update({ dueDate })

  res.status(200).json({ success: true, data: { dueDate: found.requester.dueDate } })
})

//@desc    Cancel the whole request (every request in a linked group): every offense that is not already cancelled gets a CANCELLED decision (a history row each),
//         all in one transaction. Cancelling clears the amount and the More info note on the offense, the history keeps them.
//@route   POST /api/v2/legal/traffic-citation/request/:uuid/cancel
//@access  citation.admin
export const cancelRequest = asyncHandler(async (req: Request<{ uuid: string }>, res: Response<ControllerResponse & { data: { status: RequestStatus } }>, next: NextFunction) => {
  const found = await resolveRequest(req.params.uuid)

  if(!found) {
    return next(new ErrorResponse(`Unable to find request by uuid ${ req.params.uuid }`, 404))
  }

  const offenses = await offensesOf(found.members)
  const { updatedBy } = editorTracking(req)

  await sequelize.transaction(async (transaction) => {
    for(const offense of offenses.filter(offense => offense.outcome !== 'CANCELLED')) {
      await Approval.create({ parentId: offense.uuid, outcome: 'CANCELLED', amount: null, comment: null, createdBy: updatedBy } as Types.ApprovalInterface, { transaction })
      await offense.update({ outcome: 'CANCELLED', amount: null, staffNote: null, certificateReceivedAt: null, certificateReceivedBy: null, certificateApprovedAt: null, certificateApprovedBy: null, updatedBy }, { transaction })
    }
  })

  res.status(200).json({ success: true, data: { status: 'CANCELLED' } })
})

//@desc    Reopen a cancelled request (every request in a linked group): every cancelled offense goes back to SUBMITTED (a history row each), in one transaction
//@route   POST /api/v2/legal/traffic-citation/request/:uuid/reopen
//@access  citation.admin
export const reopenRequest = asyncHandler(async (req: Request<{ uuid: string }>, res: Response<ControllerResponse & { data: { status: RequestStatus } }>, next: NextFunction) => {
  const found = await resolveRequest(req.params.uuid)

  if(!found) {
    return next(new ErrorResponse(`Unable to find request by uuid ${ req.params.uuid }`, 404))
  }

  const offenses = await offensesOf(found.members)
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
