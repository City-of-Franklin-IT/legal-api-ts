// Types
import { Sequelize, ModelStatic, Model } from "sequelize"
import { BaseInterface } from '../types'

export const REQUEST_TYPES = ['DRIVING_SCHOOL', 'CORRECTABLE'] as const
export type RequestType = typeof REQUEST_TYPES[number]

export const OFFENSE_TYPES = ['WINDOW_TINTED', 'REGISTRATION', 'DRIVERS_LICENSE', 'LIGHT_LAW', 'FINANCIAL_RESPONSIBILITY', 'HANDICAP_PARKING', 'DRIVING_SCHOOL'] as const
export type OffenseType = typeof OFFENSE_TYPES[number]

export const OUTCOMES = ['SUBMITTED', 'UNDER_REVIEW', 'CANCELLED', 'APPROVED', 'NOT_APPROVED', 'REDUCED', 'MORE_INFO', 'NOT_APPROVED_HISTORY', 'NOT_APPROVED_CHARGE'] as const
export type Outcome = typeof OUTCOMES[number]

// What the defendant is told about. A row is written each time staff answer "Ready to notify defendant?":
// NOTIFIED when they say yes (the email phase sends it), PENDING when they save without notifying.
// The latest row for a request decides whether a notification is still owed.
// attachment.kind: NULL is ordinary proof; CERTIFICATE is the defendant's driving school Certificate of Completion
export const ATTACHMENT_KINDS = ['CERTIFICATE'] as const
export type AttachmentKind = typeof ATTACHMENT_KINDS[number]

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
  /** The defendant chose Spanish: every email and message to them goes out in Spanish */
  spanish: boolean
  requestNumber: string | null
  /** The request_group this request is linked to (NULL = not linked, a group of one) */
  groupId: string | null
  uuid: string
  createdAt: Date
  updatedAt: Date
}

// Links a driving school request and a correctable request for the same citation (made at submission or by staff).
// Each member keeps its own uuid and request number; the group has its own number, one payable-by date and one notification.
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
  /** Driving school only: when staff confirmed the Certificate of Completion (NULL while it is still awaited) and who */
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
  /** When the email went out (null when nothing was sent, or sending failed). */
  sentAt: Date | null
  /** Why the email could not be sent (status stays PENDING so staff can retry). */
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
