/**
 * Admins may read and write every user record; everyone else only their own.
 * Set with ADMIN_EMAILS (comma-separated). Empty means there are no admins.
 */
export function isAdmin(subject: string): boolean {
  return (process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .includes(subject.toLowerCase());
}
