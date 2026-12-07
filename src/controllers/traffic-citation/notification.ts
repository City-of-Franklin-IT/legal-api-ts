import asyncHandler from '@/middleware/async'
import { ErrorResponse } from '@/utils/errorResponse'
import editorTracking from '@/utils/editorTracking'
import { Notification } from '@/models/traffic-citation'
import { resolveRequest, offensesOf } from '@/utils/requestGroup'
import { deriveStatus } from './requester'

// Types
import { Request, Response, NextFunction } from 'express'
import { Model } from 'sequelize'
import { ControllerResponse } from '@/controllers/types'
import * as Types from '@/models/traffic-citation/types'

type NotificationRecord = Model<Types.NotificationInterface> & Types.NotificationInterface

//@desc    Record the answer to "Ready to notify defendant?": NOTIFIED (yes, the email phase sends it) or PENDING. For a linked
//         group the row carries the group's id, and it is only accepted once every offense in the group has been reviewed.
//         The kind must match where the request stands, so a row can never claim something that did not happen.
//@route   POST /api/v2/legal/traffic-citation/request/:uuid/notification
//@access  citation.admin
export const createNotification = asyncHandler(async (req: Request<{ uuid: string }, {}, { kind?: Types.NotificationKind, status?: Types.NotificationStatus }>, res: Response<ControllerResponse & { data: Types.NotificationInterface }>, next: NextFunction) => {
  const { kind, status } = req.body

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

  const notification = await Notification.create({
    parentId: request.uuid,
    groupId: group?.uuid ?? null,
    kind,
    status,
    createdBy: editorTracking(req).updatedBy
  } as Types.NotificationInterface) as NotificationRecord

  res.status(201).json({ success: true, data: notification })
})
