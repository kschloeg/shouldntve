/**
 * The permanent admins, set with ADMIN_EMAILS (comma-separated). Other admins
 * can be appointed in the app; see roles.ts.
 */
export function isAdmin(subject: string): boolean {
  return (process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .includes(subject.toLowerCase());
}
