import { describe, expect, it } from 'vitest';
import { can, ROLES, type Permission } from '../../src/auth/roles.js';
import { actorOf } from '../../src/auth/service.js';

describe('what a role may do', () => {
  const table: Record<string, Record<Permission, boolean>> = {
    admin: { read: true, 'read-audit': true, write: true, 'manage-users': true },
    auditor: { read: true, 'read-audit': true, write: false, 'manage-users': false },
    viewer: { read: true, 'read-audit': false, write: false, 'manage-users': false },
  };

  it.each(Object.entries(table))('%s', (role, expected) => {
    for (const permission of Object.keys(expected) as Permission[])
      expect(can(role as (typeof ROLES)[number], permission), `${role} ${permission}`).toBe(
        expected[permission],
      );
  });

  it('lists the roles from most to least access', () => {
    expect([...ROLES]).toEqual(['admin', 'auditor', 'viewer']);
  });

  it('never gives a role that cannot read the right to change', () => {
    for (const role of ROLES) if (!can(role, 'read')) expect(can(role, 'write')).toBe(false);
    // Changing needs the full set: whoever may write may also read and read the audit log.
    for (const role of ROLES)
      if (can(role, 'write')) {
        expect(can(role, 'read')).toBe(true);
        expect(can(role, 'read-audit')).toBe(true);
      }
  });

  it('keeps managing people to the admin role alone', () => {
    expect(ROLES.filter((role) => can(role, 'manage-users'))).toEqual(['admin']);
  });
});

describe('how the audit log names a person', () => {
  it('uses the username', () => {
    expect(actorOf({ username: 'alice@acme.com' })).toBe('user:alice@acme.com');
    expect(actorOf({ username: 'admin' })).toBe('user:admin');
  });

  it("never exceeds the audit log's 200 characters, however long the name", () => {
    expect(actorOf({ username: `${'a'.repeat(300)}@acme.com` })).toHaveLength(200);
    expect(actorOf({ username: 'e'.repeat(195) })).toHaveLength(200);
    expect(actorOf({ username: 'e'.repeat(194) })).toHaveLength(199);
  });
});
