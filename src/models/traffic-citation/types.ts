// Types
import { Sequelize, ModelStatic, Model } from "sequelize"
import { BaseInterface } from '../types'

export const REQUEST_TYPES = ['DRIVING_SCHOOL', 'CORRECTABLE'] as const
export type RequestType = typeof REQUEST_TYPES[number]

export const OFFENSE_TYPES = ['WINDOW_TINTED', 'REGISTRATION', 'DRIVERS_LICENSE', 'LIGHT_LAW', 'FINANCIAL_RESPONSIBILITY', 'HANDICAP_PARKING', 'DRIVING_SCHOOL'] as const
export type OffenseType = typeof OFFENSE_TYPES[number]

export const OUTCOMES = ['SUBMITTED', 'UNDER_REVIEW', 'CANCELLED', 'APPROVED', 'NOT_APPROVED', 'REDUCED', 'MORE_INFO', 'NOT_APPROVED_HISTORY', 'NOT_APPROVED_CHARGE'] as const
export type Outcome = typeof OUTCOMES[number]

// Outcomes that can carry a message to the defendant (required for MORE_INFO, optional for the rest)
export const MESSAGE_OUTCOMES: Outcome[] = ['MORE_INFO', 'NOT_APPROVED', 'REDUCED', 'NOT_APPROVED_HISTORY', 'NOT_APPROVED_CHARGE']

// attachment.kind: NULL is ordinary proof; CERTIFICATE is the defendant's driving school Certificate of Completion
export const ATTACHMENT_KINDS = ['CERTIFICATE'] as const
export type AttachmentKind = typeof ATTACHMENT_KINDS[number]

// One notification row is written each time staff answer "Ready to notify defendant?" (NOTIFIED = yes, PENDING = email failed)
export const NOTIFICATION_KINDS = ['MORE_INFO', 'COMPLETED', 'DRIVING_SCHOOL', 'CANCELLED', 'CERTIFICATE'] as const
export type NotificationKind = typeof NOTIFICATION_KINDS[number]

export const NOTIFICATION_STATUSES = ['PENDING', 'NOTIFIED'] as const
export type NotificationStatus = typeof NOTIFICATION_STATUSES[number]

export interface RequesterInterface {
  id: number
  requestType: RequestType
  citationNumber: string | null
  firstName: string
  lastName: string
  email: string
  phone: string
  licenseNumber: string | null
  licenseState: string | null
  dob: string | null
  dueDate: string | null
  courtDate: string | null
  /** The defendant chose Spanish: emails to them go out in Spanish */
  spanish: boolean
  requestNumber: string | null
  /** The request_group this request is linked to (NULL = not linked, a group of one) */
  groupId: string | null
  uuid: string
  createdAt: Date
  updatedAt: Date
}

// Links a driving school and a correctable request for the same citation; the group has its own number, payable-by date and notification
export interface RequestGroupInterface {
  id: number
  groupNumber: string
  primaryId: string | null
  dueDate: string | null
  uuid: string
  createdAt: Date
  createdBy: string | null
  updatedAt: Date
  updatedBy: string | null
}

export interface OffenseInterface {
  id: number
  parentId: string
  offenseType: OffenseType
  outcome: Outcome
  amount: number | null
  staffNote: string | null
  /** Driving school only: when staff confirmed (received) and approved the Certificate of Completion, and who */
  certificateReceivedAt: Date | null
  certificateReceivedBy: string | null
  certificateApprovedAt: Date | null
  certificateApprovedBy: string | null
  uuid: string
  createdAt: Date
  updatedAt: Date
  updatedBy: string | null
}

export interface NotificationInterface extends Omit<BaseInterface, 'updatedBy' | 'updatedAt'> {
  id: number
  parentId: string
  kind: NotificationKind
  status: NotificationStatus
  groupId: string | null
  /** When the email went out (null when nothing was sent or sending failed) */
  sentAt: Date | null
  /** Why the email could not be sent (status stays PENDING) */
  sendError: string | null
}

// Append-only history of staff decisions; parentId is the offense uuid
export interface ApprovalInterface extends Omit<BaseInterface, 'updatedBy' | 'updatedAt'> {
  id: number
  parentId: string
  outcome: Outcome
  amount: number | null
  comment: string | null
}

export interface AttachmentInterface extends BaseInterface {
  id: number
  parentId: string
  offenseUuid: string | null
  fileName: string
  contentType: string
  fileSize: number
  attachment: Buffer
  caption: string | null
  isInternal: boolean | null
  /** NULL = proof file; CERTIFICATE = the driving school Certificate of Completion */
  kind: AttachmentKind | null
}

export type RequesterCreateInterface = Pick<RequesterInterface, 'requestType' | 'citationNumber' | 'firstName' | 'lastName' | 'email' | 'phone' | 'licenseNumber' | 'licenseState' | 'dob' | 'courtDate' | 'spanish'>

export type RequesterRecord = Model<RequesterInterface> & RequesterInterface
export type GroupRecord = Model<RequestGroupInterface> & RequestGroupInterface
export type OffenseRecord = Model<OffenseInterface> & OffenseInterface
export type ApprovalRecord = Model<ApprovalInterface> & ApprovalInterface
export type AttachmentRecord = Model<AttachmentInterface> & AttachmentInterface
export type NotificationRecord = Model<NotificationInterface> & NotificationInterface

export interface DatabaseInterface {
  sequelize: Sequelize
  Requester: ModelStatic<Model<RequesterInterface>>
  RequestGroup: ModelStatic<Model<RequestGroupInterface>>
  Offense: ModelStatic<Model<OffenseInterface>>
  Approval: ModelStatic<Model<ApprovalInterface>>
  Notification: ModelStatic<Model<NotificationInterface>>
  Attachment: ModelStatic<Model<AttachmentInterface>>
  [key: string]: ModelStatic<Model<any, any>> | Sequelize
}

export interface ModelWithAssociate extends ModelStatic<Model> {
  associate: (db: DatabaseInterface) => void
}
