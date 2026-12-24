import { Role } from './roles';

/**
 * Who may manage a record: whoever created it, or an admin. Records from before
 * creators were stored have no createdBy, so only admins can manage them.
 */
export function canManage(
  caller: { subject: string; role: Role },
  record: { createdBy?: string }
) {
  return caller.role === 'admin' || record.createdBy === caller.subject;
}
