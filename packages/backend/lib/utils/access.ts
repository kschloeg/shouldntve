import { isAdmin } from './admins';

/**
 * Who may manage a record: whoever created it, or an admin. Records from before
 * creators were stored have no createdBy, so only admins can manage them.
 */
export function canManage(subject: string, record: { createdBy?: string }) {
  return record.createdBy === subject || isAdmin(subject);
}
