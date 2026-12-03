import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../../src/audit/audit-log.js';
import { createAuthService, type AuthService } from '../../src/auth/service.js';
import { SessionStore } from '../../src/auth/sessions.js';
import { runMigrations } from '../../src/db/migrations/index.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { createLogger } from '../../src/lib/logger.js';
import { createMailService, type MailService } from '../../src/mail/service.js';
import { MailSettingsStore } from '../../src/mail/settings.js';
import { generateKey, keyRingFrom } from '../../src/secrets/crypto.js';
import { SecretStore } from '../../src/secrets/store.js';
import { AttemptStore } from '../../src/users/attempts.js';
import { createPasswordHasher } from '../../src/users/password.js';
import { createUsersService, type UsersService } from '../../src/users/service.js';
import { UserStore } from '../../src/users/store.js';
import { startFakeSmtp, type FakeSmtp } from '../helpers/fake-smtp.js';
import { emptyDatabase } from '../helpers/mongo.js';

const hasher = createPasswordHasher({ N: 2 ** 10, r: 8, p: 1 });
const REQUEST = { requestId: 'req-1', ip: '203.0.113.7' };

/**
 * M2b E: the whole path, with the real pieces and a mail server on this machine. A fresh hub, the
 * default admin, email set up, a person added, the email read like the person would read it, their
 * first sign-in and forced change, and a reset.
 */
describe('from a fresh hub to a person who can sign in', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let smtp: FakeSmtp;
  let users: UserStore;
  let auth: AuthService;
  let mail: MailService;
  let people: UsersService;
  let adminContext: { actor: string; requestId: string };

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    db = client.db('onboarding');
    await emptyDatabase(db);
    await runMigrations(db);
    smtp = await startFakeSmtp();
    const secrets = await SecretStore.open(
      db,
      keyRingFrom({ encryptionKey: generateKey(), previousKeys: [] }),
    );
    const audit = new AuditLog(db);
    const logger = createLogger('silent');
    users = new UserStore(db);
    const sessions = new SessionStore(db, { idleMs: 3_600_000, maxMs: 28_800_000 });
    auth = createAuthService({
      users,
      sessions,
      attempts: new AttemptStore(db),
      hasher,
      audit,
      logger,
    });
    mail = createMailService({
      store: new MailSettingsStore(db, secrets),
      audit,
      logger,
      publicUrl: 'https://hub.example.com',
    });
    people = createUsersService({
      users,
      sessions,
      hasher,
      mail,
      audit,
      logger,
      publicUrl: 'https://hub.example.com',
    });
    await users.ensureDefaultAdmin(hasher);
    adminContext = { actor: 'user:admin', requestId: 'req-admin' };
  });

  afterEach(async () => {
    await smtp.close();
  });

  const settings = () => ({
    transport: 'smtp' as const,
    host: '127.0.0.1',
    port: smtp.port,
    security: 'none' as const,
    username: 'mailer',
    password: 'smtp-secret',
    fromAddress: 'hub@example.com',
    fromName: 'The Hub',
  });
  const passwordFrom = (): string => {
    const mailText = smtp.mails.at(-1)?.data ?? '';
    // The text part may be quoted-printable; the password alphabet has no characters it would encode.
    return /Password:\s+([A-Za-z0-9]{16})/.exec(mailText)?.[1] ?? '';
  };

  it('works end to end', async () => {
    // 1. The default admin signs in and must choose a password before anything else.
    const first = await auth.signIn({ username: 'admin', password: 'admin' }, REQUEST);
    expect(first.session.mustChangePassword).toBe(true);
    const changed = await auth.changePassword(
      {
        sessionId: first.sessionId,
        session: first.session,
        currentPassword: 'admin',
        newPassword: 'the admin chose this 9',
      },
      REQUEST,
    );
    expect(changed.session.mustChangePassword).toBe(false);
    await expect(auth.signIn({ username: 'admin', password: 'admin' }, REQUEST)).rejects.toThrow();

    // 2. Nobody can be added before email is set up, and nothing is created.
    await expect(
      people.add({ email: 'alice@acme.com', role: 'auditor' }, adminContext),
    ).rejects.toMatchObject({
      code: 'EMAIL_NOT_CONFIGURED',
    });
    expect(await users.findByUsername('alice@acme.com')).toBeUndefined();

    // 3. The admin sets up email and sends a test message.
    await mail.save(settings(), adminContext);
    expect(await mail.test('admin@acme.com', adminContext)).toEqual({ ok: true });
    expect(smtp.mails).toHaveLength(1);
    expect(smtp.mails[0]).toMatchObject({ authUser: 'mailer', authPass: 'smtp-secret' });

    // 4. The admin adds a person; the hub emails them a temporary password.
    const alice = await people.add(
      { email: 'alice@acme.com', role: 'auditor', name: 'Alice' },
      adminContext,
    );
    expect(smtp.mails).toHaveLength(2);
    expect(smtp.mails[1]?.to).toEqual(['<alice@acme.com>']);
    const temporary = passwordFrom();
    expect(temporary).toHaveLength(16);
    expect(JSON.stringify(alice)).not.toContain(temporary);

    // 5. The person signs in with it, and is held to choosing their own password.
    const signedIn = await auth.signIn(
      { username: 'alice@acme.com', password: temporary },
      REQUEST,
    );
    expect(signedIn.session).toMatchObject({ role: 'auditor', mustChangePassword: true });
    const chosen = await auth.changePassword(
      {
        sessionId: signedIn.sessionId,
        session: signedIn.session,
        currentPassword: temporary,
        newPassword: 'alice picked this 42',
      },
      REQUEST,
    );
    expect(chosen.session.mustChangePassword).toBe(false);
    expect(chosen.session.role).toBe('auditor');

    // 6. The temporary password is dead; the chosen one works.
    await expect(
      auth.signIn({ username: 'alice@acme.com', password: temporary }, REQUEST),
    ).rejects.toThrow();
    await expect(
      auth.signIn({ username: 'alice@acme.com', password: 'alice picked this 42' }, REQUEST),
    ).resolves.toBeDefined();

    // 7. The admin sends a new temporary password: it arrives, Alice's session ends, her old
    //    password stops working, and she must choose again.
    const aliceSession = await auth.signIn(
      { username: 'alice@acme.com', password: 'alice picked this 42' },
      REQUEST,
    );
    await people.resetPassword(alice.id, adminContext);
    expect(smtp.mails).toHaveLength(3);
    expect(smtp.mails[2]?.data).toContain('new temporary password');
    expect(await auth.session(aliceSession.sessionId)).toBeUndefined();
    await expect(
      auth.signIn({ username: 'alice@acme.com', password: 'alice picked this 42' }, REQUEST),
    ).rejects.toThrow();
    const again = await auth.signIn(
      { username: 'alice@acme.com', password: passwordFrom() },
      REQUEST,
    );
    expect(again.session.mustChangePassword).toBe(true);
  });

  it('keeps the temporary password out of everything the hub stores and logs', async () => {
    await auth.signIn({ username: 'admin', password: 'admin' }, REQUEST);
    await mail.save(settings(), adminContext);
    await people.add({ email: 'alice@acme.com', role: 'viewer' }, adminContext);
    const temporary = passwordFrom();
    const stored = JSON.stringify([
      await db.collection('users').find().toArray(),
      await db.collection('audit_log').find().toArray(),
      await db.collection('secrets').find().toArray(),
      await db.collection('mail_settings').find().toArray(),
      await db.collection('sessions').find().toArray(),
    ]);
    expect(stored).not.toContain(temporary);
    expect(stored).not.toContain('smtp-secret');
  });

  it('does not create the person when the mail server refuses the message', async () => {
    await smtp.close();
    smtp = await startFakeSmtp({ rejectRcpt: true });
    await mail.save(settings(), adminContext);
    await expect(
      people.add({ email: 'alice@acme.com', role: 'viewer' }, adminContext),
    ).rejects.toMatchObject({
      code: 'EMAIL_SEND_FAILED',
    });
    expect(await users.findByUsername('alice@acme.com')).toBeUndefined();
  });

  it('lets a temporary password expire', async () => {
    await mail.save(settings(), adminContext);
    await people.add({ email: 'alice@acme.com', role: 'viewer' }, adminContext);
    const temporary = passwordFrom();
    await db
      .collection('users')
      .updateOne(
        { username: 'alice@acme.com' },
        { $set: { tempPasswordExpiresAt: new Date(Date.now() - 1_000) } },
      );
    await expect(
      auth.signIn({ username: 'alice@acme.com', password: temporary }, REQUEST),
    ).rejects.toMatchObject({
      code: 'INVALID_CREDENTIALS',
    });
  });
});
