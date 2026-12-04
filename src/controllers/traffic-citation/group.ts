import asyncHandler from '@/middleware/async'
import { ErrorResponse } from '@/utils/errorResponse'
import editorTracking from '@/utils/editorTracking'
import { normalizeRequestNumber } from '@/utils/requestNumber'
import { newPublicNumber, resolveRequest, membersOfGroup, GroupRecord } from '@/utils/requestGroup'
import { sequelize, Requester, RequestGroup, Notification } from '@/models/traffic-citation'

// Types
import { Request, Response, NextFunction } from 'express'
import * as Types from '@/models/traffic-citation/types'

const summary = (group: GroupRecord, members: Array<Pick<Types.RequesterInterface, 'uuid' | 'requestNumber' | 'requestType'>>) => ({
  uuid: group.uuid,
  groupNumber: group.groupNumber,
  primaryId: group.primaryId,
  dueDate: group.dueDate,
  members: members.map(({ uuid, requestNumber, requestType }) => ({ uuid, requestNumber, requestType }))
})

//@desc    Link two requests (or a request and a group) so the defendant sees one status page and is told once, when everything has
//         been reviewed. Each request keeps its own uuid and request number. Staff choose what to link: the review screen suggests
//         requests for the same citation, and staff can also link any request by its request or group number (for example when the
//         defendant did not know the citation number), so the citation is not checked here. If neither is in a group a new one is
//         made; if one is, the other joins it; two requests that are both in groups must be unlinked first.
//@route   POST /api/v2/legal/traffic-citation/request/:uuid/link   body: { withId }  (request number, group number or uuid)
//@access  citation.admin
export const linkRequests = asyncHandler(async (req: Request<{ uuid: string }, {}, { withId?: string }>, res: Response, next: NextFunction) => {
  const [a, b] = await Promise.all([resolveRequest(req.params.uuid), req.body.withId ? resolveRequest(req.body.withId) : null])

  if(!a || !b) {
    return next(new ErrorResponse('Unable to find the request to link', 404))
  }

  if(a.members.some(member => b.members.some(other => other.uuid === member.uuid))) {
    return next(new ErrorResponse('These requests are already linked', 409))
  }

  if(a.group && b.group) {
    return next(new ErrorResponse('Both of these are already linked to other requests. Unlink one first', 409))
  }

  const { updatedBy } = editorTracking(req)

  const result = await sequelize.transaction(async (transaction) => {
    let group = a.group ?? b.group

    if(!group) {
      // The earlier request is the one the defendant is contacted on, until staff choose otherwise
      const [first] = [...a.members, ...b.members].sort((x, y) => x.id - y.id)

      group = await RequestGroup.create({
        groupNumber: await newPublicNumber(),
        primaryId: first.uuid,
        dueDate: null,
        createdBy: updatedBy,
        updatedBy
      } as Types.RequestGroupInterface, { transaction }) as GroupRecord
    }

    const joining = [...a.members, ...b.members].filter(member => member.groupId !== group!.uuid)

    for(const member of joining) {
      // A payable-by date already set on a request is kept for the group when the group has none yet
      if(member.dueDate && !group.dueDate) await group.update({ dueDate: member.dueDate, updatedBy }, { transaction })

      await member.update({ groupId: group.uuid }, { transaction })
    }

    return { group, members: await membersOfGroup(group.uuid, transaction) }
  })

  res.status(200).json({ success: true, data: summary(result.group, result.members) })
})

//@desc    Take one request out of its group. A group left with one request is dissolved. A payable-by date set on the group stays
//         with the request that leaves, so it is not lost.
//@route   POST /api/v2/legal/traffic-citation/request/:uuid/unlink   (:uuid is the request to take out, not the group)
//@access  citation.admin
export const unlinkRequest = asyncHandler(async (req: Request<{ uuid: string }>, res: Response, next: NextFunction) => {
  const found = await resolveRequest(req.params.uuid)

  const id = normalizeRequestNumber(req.params.uuid)
  const leaving = found?.members.find(member => member.uuid === req.params.uuid || member.requestNumber === id)

  if(!found || !leaving) {
    return next(new ErrorResponse('Unable to find the request to unlink', 404))
  }

  const group = found.group

  if(!group) {
    return next(new ErrorResponse('This request is not linked to another', 409))
  }

  const { updatedBy } = editorTracking(req)
  const remaining = found.members.filter(member => member.uuid !== leaving.uuid)

  await sequelize.transaction(async (transaction) => {
    await leaving.update({ groupId: null, dueDate: leaving.dueDate ?? group.dueDate }, { transaction })

    if(remaining.length <= 1) {
      // Nothing left to link: dissolve the group (its answers to "Ready to notify?" stay on the requests they were recorded for)
      for(const member of remaining) await member.update({ groupId: null, dueDate: member.dueDate ?? group.dueDate }, { transaction })

      await Notification.update({ groupId: null }, { where: { groupId: group.uuid }, transaction })
      await group.destroy({ transaction })
    } else if(group.primaryId === leaving.uuid) {
      await group.update({ primaryId: remaining[0].uuid, updatedBy }, { transaction })
    }
  })

  res.status(200).json({ success: true, data: { unlinked: leaving.uuid, groupDissolved: remaining.length <= 1 } })
})

//@desc    Choose which request's email and phone the defendant is contacted on
//@route   PUT /api/v2/legal/traffic-citation/request/:uuid/primary   body: { primaryUuid }   (:uuid is the group or any request in it)
//@access  citation.admin
export const setPrimary = asyncHandler(async (req: Request<{ uuid: string }, {}, { primaryUuid?: string }>, res: Response, next: NextFunction) => {
  const found = await resolveRequest(req.params.uuid)

  if(!found || !found.group) {
    return next(new ErrorResponse('Unable to find a linked group', 404))
  }

  if(!found.members.some(member => member.uuid === req.body.primaryUuid)) {
    return next(new ErrorResponse('The contact must be one of the linked requests', 400))
  }

  await found.group.update({ primaryId: req.body.primaryUuid, updatedBy: editorTracking(req).updatedBy })

  res.status(200).json({ success: true, data: summary(found.group, found.members) })
})
