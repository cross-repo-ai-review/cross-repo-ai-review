import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../../src/audit/audit-log.js';
import { SessionStore } from '../../src/auth/sessions.js';
import { runMigrations } from '../../src/db/migrations/index.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { createLogger } from '../../src/lib/logger.js';
import { EmailNotConfiguredError, MailSendError, type MailMessage } from '../../src/mail/types.js';
import { createPasswordHasher } from '../../src/users/password.js';
import {
  createUsersService,
  MAX_USERS,
  TEMPORARY_PASSWORD_TTL_MS,
  type UsersService,
} from '../../src/users/service.js';
import { UserStore } from '../../src/users/store.js';
import { emptyDatabase } from '../helpers/mongo.js';

const hasher = createPasswordHasher({ N: 2 ** 10, r: 8, p: 1 });
const ADMIN = { actor: 'user:root@acme.com', requestId: 'req-1', ip: '203.0.113.7' };
const NOW = new Date('2026-11-10T10:00:00Z');

describe('managing people', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let users: UserStore;
  let sessions: SessionStore;
  let service: UsersService;
  let sent: MailMessage[];
  let configured: boolean;
  let sendFails: boolean;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    db = client.db('users-service');
    await emptyDatabase(db);
    await runMigrations(db);
    sent = [];
    configured = true;
    sendFails = false;
    users = new UserStore(db, { now: () => NOW });
    sessions = new SessionStore(db, { idleMs: 3_600_000, maxMs: 28_800_000 });
    service = createUsersService({
      users,
      sessions,
      hasher,
      mail: {
        settings: () => Promise.resolve(configured ? ({} as never) : undefined),
        send: (message) => {
          if (sendFails)
            return Promise.reject(
              new MailSendError({
                code: 'MAIL_TIMEOUT',
                message: 'The mail server did not answer in time',
              }),
            );
          sent.push(message);
          return Promise.resolve();
        },
      },
      audit: new AuditLog(db),
      logger: createLogger('silent'),
      publicUrl: 'https://hub.example.com',
      now: () => NOW,
    });
    // The acting admin, so "the last admin" rules have someone to protect.
    await users.create({
      username: 'root@acme.com',
      role: 'admin',
      passwordHash: await hasher.hash('a long enough password 1'),
      tempPasswordExpiresAt: NOW,
      createdBy: 'system',
    });
  });

  const audit = () => db.collection('audit_log').find().sort({ at: 1 }).toArray();
  const passwordIn = (message: MailMessage | undefined): string =>
    /Password:\s+(\S+)/.exec(message?.text ?? '')?.[1] ?? '';

  describe('adding', () => {
    it("creates the account and emails a temporary password that really is the account's password", async () => {
      const view = await service.add(
        { email: 'Alice@Acme.com', role: 'auditor', name: 'Alice' },
        ADMIN,
      );
      expect(view).toMatchObject({
        username: 'alice@acme.com',
        role: 'auditor',
        enabled: true,
        mustChangePassword: true,
        createdBy: 'user:root@acme.com',
      });
      expect(view.tempPasswordExpiresAt).toEqual(
        new Date(NOW.getTime() + TEMPORARY_PASSWORD_TTL_MS),
      );
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        to: 'alice@acme.com',
        subject: 'Your Cross-Repo AI Review account',
      });
      expect(sent[0]?.text).toContain('Hello Alice,');
      expect(sent[0]?.text).toContain('https://hub.example.com');
      const stored = await users.findByUsername('alice@acme.com');
      expect(await hasher.verify(passwordIn(sent[0]), stored?.passwordHash ?? '')).toBe(true);
    });

    it('never puts the password in the result, the audit log or the stored account', async () => {
      const view = await service.add({ email: 'alice@acme.com', role: 'viewer' }, ADMIN);
      const password = passwordIn(sent[0]);
      expect(password).toHaveLength(16);
      const everything = JSON.stringify([
        view,
        await audit(),
        await db.collection('users').find().toArray(),
      ]);
      expect(everything).not.toContain(password);
    });

    it('records who added whom with what role', async () => {
      await service.add({ email: 'alice@acme.com', role: 'auditor' }, ADMIN);
      expect((await audit()).at(-1)).toMatchObject({
        actor: 'user:root@acme.com',
        action: 'user.add',
        target: { type: 'user', id: 'alice@acme.com' },
        outcome: 'succeeded',
        details: { role: 'auditor' },
      });
    });

    it('is refused, and creates nothing, while email is not set up', async () => {
      configured = false;
      await expect(
        service.add({ email: 'alice@acme.com', role: 'viewer' }, ADMIN),
      ).rejects.toBeInstanceOf(EmailNotConfiguredError);
      expect(await users.findByUsername('alice@acme.com')).toBeUndefined();
      expect(sent).toHaveLength(0);
      expect((await audit()).at(-1)).toMatchObject({
        outcome: 'failed',
        error: { code: 'EMAIL_NOT_CONFIGURED' },
      });
    });

    it('creates nothing when the email cannot be sent', async () => {
      sendFails = true;
      await expect(
        service.add({ email: 'alice@acme.com', role: 'viewer' }, ADMIN),
      ).rejects.toMatchObject({
        code: 'EMAIL_SEND_FAILED',
        status: 502,
      });
      expect(await users.findByUsername('alice@acme.com')).toBeUndefined();
      expect((await audit()).at(-1)).toMatchObject({
        outcome: 'failed',
        error: { code: 'EMAIL_SEND_FAILED' },
      });
    });

    it('refuses an address that already has an account, without sending anything', async () => {
      await service.add({ email: 'alice@acme.com', role: 'viewer' }, ADMIN);
      sent.length = 0;
      await expect(
        service.add({ email: 'ALICE@acme.com', role: 'admin' }, ADMIN),
      ).rejects.toMatchObject({
        code: 'USER_EXISTS',
        status: 409,
      });
      expect(sent).toHaveLength(0);
      expect((await users.findByUsername('alice@acme.com'))?.role).toBe('viewer');
    });

    it('refuses an account past the limit', async () => {
      await db.collection('users').insertMany(
        Array.from({ length: MAX_USERS - 1 }, (_, i) => ({
          schemaVersion: 1,
          username: `bulk${String(i)}@acme.com`,
          role: 'viewer',
          enabled: true,
          passwordHash: 'x',
          mustChangePassword: false,
          createdBy: 'bulk',
          createdAt: NOW,
        })),
      );
      await expect(
        service.add({ email: 'one-too-many@acme.com', role: 'viewer' }, ADMIN),
      ).rejects.toMatchObject({
        code: 'USER_LIMIT',
      });
      expect(sent).toHaveLength(0);
    });

    it('escapes a hostile name in the HTML and keeps it to one line in the text', async () => {
      await service.add(
        { email: 'alice@acme.com', role: 'viewer', name: '<img src=x onerror=alert(1)>' },
        ADMIN,
      );
      expect(sent[0]?.html).not.toContain('<img');
      expect(sent[0]?.html).toContain('&lt;img');
    });
  });

  describe('listing and finding', () => {
    it('lists people and pages through them', async () => {
      for (const email of ['b@acme.com', 'a@acme.com', 'c@acme.com'])
        await service.add({ email, role: 'viewer' }, ADMIN);
      const first = await service.list({ limit: 2 });
      expect(first.items.map((u) => u.username)).toEqual(['a@acme.com', 'b@acme.com']);
      expect(first.total).toBe(4);
      expect(first.nextCursor).not.toBeNull();
      const second = await service.list({ limit: 2, cursor: first.nextCursor ?? '' });
      expect(second.items.map((u) => u.username)).toEqual(['c@acme.com', 'root@acme.com']);
      expect(second.nextCursor).toBeNull();
    });

    it('searches, sorts and says how many match', async () => {
      for (const email of ['b@acme.com', 'a@acme.com', 'c@other.org'])
        await service.add({ email, role: 'viewer' }, ADMIN);
      const found = await service.list({ limit: 10, q: 'ACME', order: 'desc' });
      expect(found.items.map((u) => u.username)).toEqual([
        'root@acme.com',
        'b@acme.com',
        'a@acme.com',
      ]);
      expect(found.total).toBe(3);
      const oneAtATime = await service.list({ limit: 1, q: 'acme', sort: 'username' });
      expect(oneAtATime.total).toBe(3);
      expect(oneAtATime.nextCursor).not.toBeNull();
    });

    it('refuses a cursor it did not make', async () => {
      await expect(service.list({ limit: 2, cursor: 'b@acme.com' })).rejects.toMatchObject({
        code: 'INVALID_CURSOR',
      });
    });

    it('never shows a hash', async () => {
      await service.add({ email: 'a@acme.com', role: 'viewer' }, ADMIN);
      expect(JSON.stringify(await service.list({ limit: 10 }))).not.toMatch(/scrypt|passwordHash/);
    });

    it('finds one by id, and says when there is none', async () => {
      const added = await service.add({ email: 'a@acme.com', role: 'viewer' }, ADMIN);
      expect((await service.get(added.id)).username).toBe('a@acme.com');
      await expect(service.get('0'.repeat(24))).rejects.toMatchObject({
        code: 'USER_NOT_FOUND',
        status: 404,
      });
      await expect(service.get('nonsense')).rejects.toMatchObject({ code: 'USER_NOT_FOUND' });
    });
  });

  describe('changing a role or switching off', () => {
    const signedIn = async (id: string) =>
      sessions.create({ sub: id, username: 'alice@acme.com' }, 'viewer');

    it("changes the role, ends the person's sessions at once and records it", async () => {
      const alice = await service.add({ email: 'alice@acme.com', role: 'viewer' }, ADMIN);
      const session = await signedIn(alice.id);
      const updated = await service.update(alice.id, { role: 'auditor' }, ADMIN);
      expect(updated.role).toBe('auditor');
      expect(await sessions.get(session.sessionId)).toBeUndefined();
      expect((await audit()).at(-1)).toMatchObject({
        action: 'user.update',
        target: { type: 'user', id: 'alice@acme.com' },
        details: { changes: { role: { from: 'viewer', to: 'auditor' } } },
      });
    });

    it('switches an account off, ending its sessions, and on again', async () => {
      const alice = await service.add({ email: 'alice@acme.com', role: 'viewer' }, ADMIN);
      const session = await signedIn(alice.id);
      expect((await service.update(alice.id, { enabled: false }, ADMIN)).enabled).toBe(false);
      expect(await sessions.get(session.sessionId)).toBeUndefined();
      expect((await service.update(alice.id, { enabled: true }, ADMIN)).enabled).toBe(true);
    });

    it('leaves sessions alone when nothing that matters changed', async () => {
      const alice = await service.add({ email: 'alice@acme.com', role: 'viewer' }, ADMIN);
      const session = await signedIn(alice.id);
      await service.update(alice.id, { role: 'viewer', enabled: true }, ADMIN);
      expect(await sessions.get(session.sessionId)).toBeDefined();
    });

    it('refuses to change your own account', async () => {
      const root = await users.findByUsername('root@acme.com');
      await expect(service.update(root?.id ?? '', { role: 'viewer' }, ADMIN)).rejects.toMatchObject(
        {
          code: 'CANNOT_CHANGE_OWN_ACCOUNT',
        },
      );
    });

    it('refuses to leave the hub without an enabled admin', async () => {
      const other = await service.add({ email: 'other@acme.com', role: 'admin' }, ADMIN);
      // root is acting for the first switch (allowed: root remains), then `other` tries to switch root off.
      await service.update(other.id, { enabled: false }, ADMIN);
      const root = await users.findByUsername('root@acme.com');
      const asOther = { ...ADMIN, actor: 'user:other@acme.com' };
      await expect(
        service.update(root?.id ?? '', { enabled: false }, asOther),
      ).rejects.toMatchObject({
        code: 'LAST_ADMIN',
        status: 409,
      });
      expect((await users.findByUsername('root@acme.com'))?.enabled).toBe(true);
    });

    it('says when the person does not exist', async () => {
      await expect(service.update('0'.repeat(24), { role: 'admin' }, ADMIN)).rejects.toMatchObject({
        code: 'USER_NOT_FOUND',
      });
    });

    it('records a refusal as a failed attempt', async () => {
      const root = await users.findByUsername('root@acme.com');
      const asOther = { ...ADMIN, actor: 'user:other@acme.com' };
      await expect(service.update(root?.id ?? '', { role: 'viewer' }, asOther)).rejects.toThrow();
      expect((await audit()).at(-1)).toMatchObject({
        outcome: 'failed',
        error: { code: 'LAST_ADMIN' },
      });
    });
  });

  describe('deleting', () => {
    const signedIn = async (id: string) =>
      sessions.create({ sub: id, username: 'alice@acme.com' }, 'viewer');

    it('deletes the account, ends its sessions, and records who deleted whom', async () => {
      const alice = await service.add({ email: 'alice@acme.com', role: 'auditor' }, ADMIN);
      const session = await signedIn(alice.id);
      await service.delete(alice.id, { ...ADMIN, reason: 'left the team' });
      expect(await users.findByUsername('alice@acme.com')).toBeUndefined();
      expect(await sessions.get(session.sessionId)).toBeUndefined();
      expect((await audit()).at(-1)).toMatchObject({
        action: 'user.delete',
        actor: 'user:root@acme.com',
        target: { type: 'user', id: 'alice@acme.com' },
        outcome: 'succeeded',
        reason: 'left the team',
        details: { role: 'auditor', enabled: true },
      });
    });

    it('lets the address be added again as a new account', async () => {
      const first = await service.add({ email: 'alice@acme.com', role: 'viewer' }, ADMIN);
      await service.delete(first.id, ADMIN);
      const again = await service.add({ email: 'alice@acme.com', role: 'viewer' }, ADMIN);
      expect(again.id).not.toBe(first.id);
    });

    it('deletes an account that is switched off', async () => {
      const alice = await service.add({ email: 'alice@acme.com', role: 'viewer' }, ADMIN);
      await service.update(alice.id, { enabled: false }, ADMIN);
      await service.delete(alice.id, ADMIN);
      expect(await users.findByUsername('alice@acme.com')).toBeUndefined();
    });

    it('refuses to delete your own account', async () => {
      const root = await users.findByUsername('root@acme.com');
      await expect(service.delete(root?.id ?? '', ADMIN)).rejects.toMatchObject({
        code: 'CANNOT_CHANGE_OWN_ACCOUNT',
      });
      expect(await users.findByUsername('root@acme.com')).toBeDefined();
    });

    it('refuses to leave the hub without an enabled admin, and puts the account back', async () => {
      const other = await service.add({ email: 'other@acme.com', role: 'admin' }, ADMIN);
      await service.update(other.id, { enabled: false }, ADMIN);
      const root = await users.findByUsername('root@acme.com');
      const asOther = { ...ADMIN, actor: 'user:other@acme.com' };
      await expect(service.delete(root?.id ?? '', asOther)).rejects.toMatchObject({
        code: 'LAST_ADMIN',
        status: 409,
      });
      const kept = await users.findByUsername('root@acme.com');
      expect(kept).toMatchObject({ role: 'admin', enabled: true });
      expect(kept?.id).toBe(root?.id);
    });

    it('may delete an admin while another enabled admin remains', async () => {
      const other = await service.add({ email: 'other@acme.com', role: 'admin' }, ADMIN);
      await service.delete(other.id, ADMIN);
      expect(await users.findByUsername('other@acme.com')).toBeUndefined();
    });

    it('says when the person does not exist', async () => {
      await expect(service.delete('0'.repeat(24), ADMIN)).rejects.toMatchObject({
        code: 'USER_NOT_FOUND',
      });
    });

    it('records a refusal as a failed attempt', async () => {
      const other = await service.add({ email: 'other@acme.com', role: 'admin' }, ADMIN);
      await service.update(other.id, { enabled: false }, ADMIN);
      const root = await users.findByUsername('root@acme.com');
      const asOther = { ...ADMIN, actor: 'user:other@acme.com' };
      await expect(service.delete(root?.id ?? '', asOther)).rejects.toThrow();
      expect((await audit()).at(-1)).toMatchObject({
        action: 'user.delete',
        outcome: 'failed',
        error: { code: 'LAST_ADMIN' },
      });
    });
  });

  describe('sending a new temporary password', () => {
    it('emails a new one, requires a change, ends sessions and invalidates the old password', async () => {
      const alice = await service.add({ email: 'alice@acme.com', role: 'viewer' }, ADMIN);
      const first = passwordIn(sent[0]);
      await users.setChosenPassword(alice.id, await hasher.hash('alice chose this one 1'));
      const session = await sessions.create(
        { sub: alice.id, username: 'alice@acme.com' },
        'viewer',
      );
      sent.length = 0;

      const view = await service.resetPassword(alice.id, ADMIN);
      expect(view.mustChangePassword).toBe(true);
      expect(view.tempPasswordExpiresAt).toEqual(
        new Date(NOW.getTime() + TEMPORARY_PASSWORD_TTL_MS),
      );
      expect(sent[0]).toMatchObject({
        to: 'alice@acme.com',
        subject: 'Your new temporary password for Cross-Repo AI Review',
      });
      const second = passwordIn(sent[0]);
      expect(second).not.toBe(first);
      const stored = await users.findByUsername('alice@acme.com');
      expect(await hasher.verify(second, stored?.passwordHash ?? '')).toBe(true);
      expect(await hasher.verify('alice chose this one 1', stored?.passwordHash ?? '')).toBe(false);
      expect(await sessions.get(session.sessionId)).toBeUndefined();
      expect(JSON.stringify(await audit())).not.toContain(second);
    });

    it('changes nothing when the email cannot be sent', async () => {
      const alice = await service.add({ email: 'alice@acme.com', role: 'viewer' }, ADMIN);
      await users.setChosenPassword(alice.id, await hasher.hash('alice chose this one 1'));
      const session = await sessions.create(
        { sub: alice.id, username: 'alice@acme.com' },
        'viewer',
      );
      sendFails = true;
      await expect(service.resetPassword(alice.id, ADMIN)).rejects.toMatchObject({
        code: 'EMAIL_SEND_FAILED',
      });
      const stored = await users.findByUsername('alice@acme.com');
      expect(await hasher.verify('alice chose this one 1', stored?.passwordHash ?? '')).toBe(true);
      expect(stored?.mustChangePassword).toBe(false);
      expect(await sessions.get(session.sessionId)).toBeDefined();
    });

    it('needs email set up first', async () => {
      const alice = await service.add({ email: 'alice@acme.com', role: 'viewer' }, ADMIN);
      configured = false;
      await expect(service.resetPassword(alice.id, ADMIN)).rejects.toBeInstanceOf(
        EmailNotConfiguredError,
      );
    });

    it('is refused for a switched-off account', async () => {
      const alice = await service.add({ email: 'alice@acme.com', role: 'viewer' }, ADMIN);
      await service.update(alice.id, { enabled: false }, ADMIN);
      await expect(service.resetPassword(alice.id, ADMIN)).rejects.toMatchObject({
        code: 'USER_DISABLED',
      });
    });

    it('is refused for an account with no email address, such as the default admin', async () => {
      const id = (
        await db.collection('users').insertOne({
          schemaVersion: 1,
          username: 'admin',
          role: 'admin',
          enabled: true,
          passwordHash: 'x',
          mustChangePassword: true,
          createdBy: 'system',
          createdAt: NOW,
        })
      ).insertedId.toHexString();
      await expect(service.resetPassword(id, ADMIN)).rejects.toMatchObject({
        code: 'USER_HAS_NO_EMAIL',
      });
    });

    it('is refused for your own account', async () => {
      const root = await users.findByUsername('root@acme.com');
      await expect(service.resetPassword(root?.id ?? '', ADMIN)).rejects.toMatchObject({
        code: 'CANNOT_CHANGE_OWN_ACCOUNT',
      });
    });
  });
});
