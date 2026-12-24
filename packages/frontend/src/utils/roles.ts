/** Mirrors the backend, which is what actually enforces these. */
export const ROLES = ['blocked', 'guest', 'member', 'admin'] as const;
export type Role = (typeof ROLES)[number];

export const atLeast = (role: Role | null, minimum: Role) =>
  !!role && ROLES.indexOf(role) >= ROLES.indexOf(minimum);
