// Types
import { EntraUserInterface } from '../../middleware/auth/types'
import { Resolved } from '../../utils/requestGroup'
import { RequesterInterface } from '../../models/traffic-citation/types'

declare global {
  namespace Express {
    interface Request {
      entra?: EntraUserInterface
      requester?: RequesterInterface
      /** The requester's linked group and every request in it (just the request itself when it is not linked) */
      requesterGroup?: Resolved
    }
  }
}

export {}
