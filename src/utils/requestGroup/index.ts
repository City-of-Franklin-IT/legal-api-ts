import { Op } from 'sequelize'
import { ErrorResponse } from '../errorResponse'
import { generateRequestNumber, isRequestNumber, normalizeRequestNumber } from '../requestNumber'
import { Requester, RequestGroup, Offense } from '../../models/traffic-citation'

// Types
import { Model, Transaction } from 'sequelize'
import * as Types from '../../models/traffic-citation/types'

export type RequesterRecord = Model<Types.RequesterInterface> & Types.RequesterInterface
export type GroupRecord = Model<Types.RequestGroupInterface> & Types.RequestGroupInterface
type OffenseRecord = Model<Types.OffenseInterface> & Types.OffenseInterface

export interface Resolved {
  /** The request that was asked for (the group's primary when a group was asked for) */
  requester: RequesterRecord
  /** The linked group, or null when the request is not linked (a group of one) */
  group: GroupRecord | null
  /** Every request in the group, oldest first; just the request itself when it is not linked */
  members: RequesterRecord[]
}

//@desc    A number nobody has yet. Request numbers and group numbers share one format, so check both tables.
export const newPublicNumber = async (): Promise<string> => {
  for(let attempt = 0; attempt < 10; attempt++) {
    const number = generateRequestNumber()

    const [asRequest, asGroup] = await Promise.all([
      Requester.findOne({ where: { requestNumber: number }, attributes: ['id'] }),
      RequestGroup.findOne({ where: { groupNumber: number }, attributes: ['id'] })
    ])

    if(!asRequest && !asGroup) return number
  }

  throw new ErrorResponse('Unable to create a request number, please try again', 500)
}

//@desc    The members of a group, oldest first. `exclude` leaves out one request (used when unlinking).
export const membersOfGroup = async (groupId: string, transaction?: Transaction): Promise<RequesterRecord[]> =>
  await Requester.findAll({ where: { groupId }, order: [['id', 'asc']], transaction }) as RequesterRecord[]

const resolveRequester = async (requester: RequesterRecord): Promise<Resolved> => {
  if(!requester.groupId) return { requester, group: null, members: [requester] }

  const group = await RequestGroup.findOne({ where: { uuid: requester.groupId } }) as GroupRecord | null
  const members = group ? await membersOfGroup(group.uuid) : [requester]

  return { requester, group, members }
}

//@desc    Find what an id points at: a request (by request number or uuid) or a linked group (by group number or uuid).
//         Either way the answer carries the whole group, so callers work on every member.
export const resolveRequest = async (id: string): Promise<Resolved | null> => {
  const asNumber = isRequestNumber(id)
  const key = asNumber ? normalizeRequestNumber(id) : id

  const requester = await Requester.findOne({ where: asNumber ? { requestNumber: key } : { uuid: key } }) as RequesterRecord | null

  if(requester) return resolveRequester(requester)

  const group = await RequestGroup.findOne({ where: asNumber ? { groupNumber: key } : { uuid: key } }) as GroupRecord | null

  if(!group) return null

  const members = await membersOfGroup(group.uuid)
  const primary = members.find(member => member.uuid === group.primaryId) ?? members[0]

  return primary ? { requester: primary, group, members } : null
}

//@desc    Same as resolveRequest for a request that is already loaded (the requester token's request)
export const resolveMembers = (requester: RequesterRecord): Promise<Resolved> => resolveRequester(requester)

//@desc    Every offense of every member, oldest first
export const offensesOf = async (members: Array<Pick<Types.RequesterInterface, 'uuid'>>, transaction?: Transaction): Promise<OffenseRecord[]> =>
  await Offense.findAll({ where: { parentId: { [Op.in]: members.map(member => member.uuid) } }, order: [['id', 'asc']], transaction }) as OffenseRecord[]

const clean = (value: string | null | undefined) => (value ?? '').trim().toLowerCase()

//@desc    The same citation (used to suggest links; staff can also link any request by number). Requests made with a license number and date of birth instead of a citation number match on the
//         license (state and number) when neither has a citation number.
export const sameCitation = (a: Pick<Types.RequesterInterface, 'citationNumber' | 'licenseState' | 'licenseNumber'>, b: Pick<Types.RequesterInterface, 'citationNumber' | 'licenseState' | 'licenseNumber'>): boolean => {
  if(clean(a.citationNumber) && clean(b.citationNumber)) return clean(a.citationNumber) === clean(b.citationNumber)
  if(clean(a.citationNumber) || clean(b.citationNumber)) return false

  return !!clean(a.licenseNumber) && clean(a.licenseNumber) === clean(b.licenseNumber) && clean(a.licenseState) === clean(b.licenseState)
}
