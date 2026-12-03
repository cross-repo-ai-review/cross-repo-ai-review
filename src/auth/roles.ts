export const ROLES = ['admin', 'auditor', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

/** What a role may do. Roles are cumulative: an admin can do what an auditor can. */
export type Permission = 'read' | 'read-audit' | 'write' | 'manage-users';

const ALLOWED: Record<Role, readonly Permission[]> = {
  admin: ['read', 'read-audit', 'write', 'manage-users'],
  auditor: ['read', 'read-audit'],
  viewer: ['read'],
};

export function can(role: Role, permission: Permission): boolean {
  return ALLOWED[role].includes(permission);
}
