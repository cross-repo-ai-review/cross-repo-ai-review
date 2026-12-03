import { createServer, type Server, type Socket } from 'node:net';
import { createServer as createTlsServer } from 'node:tls';

export interface ReceivedMail {
  from: string;
  to: string[];
  data: string;
  authUser?: string;
  authPass?: string;
}

export interface FakeSmtpOptions {
  /** Answer the login with 535. */
  rejectAuth?: boolean;
  /** Answer RCPT TO with 550. */
  rejectRcpt?: boolean;
  /** Answer the first this-many RCPT TO with 450 (try later, as greylisting does), then accept. */
  tempFailRcpt?: number;
  /** Answer a login with this token (XOAUTH2) with 535. */
  rejectToken?: string;
  /** Offer STARTTLS in EHLO (the fake cannot actually upgrade, so a client that tries gets a failure). */
  offerStartTls?: boolean;
  /** Never answer after the connection opens. */
  silent?: boolean;
  /** Offer AUTH at all. */
  offerAuth?: boolean;
  /** The address to listen on; `127.0.0.1` unless a test needs the IPv6 loopback. */
  listenOn?: string;
  /** Speak TLS from the start (the `tls` mode), with this key and certificate chain. */
  tls?: { key: string; cert: string };
}

export interface FakeSmtp {
  port: number;
  /** Everything the server saw, line by line, to check what was (and was not) sent. */
  transcript: string[];
  mails: ReceivedMail[];
  close(): Promise<void>;
}

/**
 * A small SMTP server on this machine, enough for nodemailer: EHLO, AUTH PLAIN and LOGIN, MAIL FROM,
 * RCPT TO, DATA and QUIT. It does TLS from the start when given a key (`tls`), but cannot upgrade a plain connection. Tests use it to check what the hub really sends.
 */
export async function startFakeSmtp(options: FakeSmtpOptions = {}): Promise<FakeSmtp> {
  const transcript: string[] = [];
  const mails: ReceivedMail[] = [];
  const sockets = new Set<Socket>();
  let tempFailures = 0;

  const onConnection = (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    if (options.silent === true) return;
    const send = (line: string) => socket.write(`${line}\r\n`);
    let buffer = '';
    let inData = false;
    let data = '';
    let current: ReceivedMail = { from: '', to: [], data: '' };
    let authStep: 'user' | 'pass' | undefined;
    let authUser = '';

    send('220 fake.smtp ESMTP');
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        if (inData) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end === -1) return;
          data += buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          inData = false;
          current.data = data;
          mails.push(current);
          current = { from: '', to: [], data: '' };
          send('250 2.0.0 queued');
          continue;
        }
        const eol = buffer.indexOf('\r\n');
        if (eol === -1) return;
        const line = buffer.slice(0, eol);
        buffer = buffer.slice(eol + 2);
        transcript.push(line);

        if (authStep === 'user') {
          authUser = Buffer.from(line, 'base64').toString();
          authStep = 'pass';
          send('334 UGFzc3dvcmQ6');
        } else if (authStep === 'pass') {
          authStep = undefined;
          if (options.rejectAuth === true) send('535 5.7.8 Authentication credentials invalid');
          else {
            current.authUser = authUser;
            current.authPass = Buffer.from(line, 'base64').toString();
            send('235 2.7.0 Authentication successful');
          }
        } else if (/^EHLO /i.test(line) || /^HELO /i.test(line)) {
          const lines = ['250-fake.smtp', '250-8BITMIME'];
          if (options.offerAuth !== false) lines.push('250-AUTH PLAIN LOGIN XOAUTH2');
          if (options.offerStartTls === true) lines.push('250-STARTTLS');
          lines.push('250 SIZE 10485760');
          lines.forEach(send);
        } else if (/^AUTH XOAUTH2 /i.test(line)) {
          // base64("user=" + user + "\x01auth=Bearer " + token + "\x01\x01")
          const text = Buffer.from(line.slice(13), 'base64').toString();
          const [userPart = '', authPart = ''] = text.split('\u0001');
          const user = userPart.replace(/^user=/, '');
          const token = authPart.replace(/^auth=Bearer /, '');
          if (options.rejectAuth === true || token === options.rejectToken)
            send('535 5.7.3 Authentication unsuccessful');
          else {
            current.authUser = user;
            current.authPass = token;
            send('235 2.7.0 Authentication successful');
          }
        } else if (/^AUTH PLAIN /i.test(line)) {
          const [, user = '', pass = ''] = Buffer.from(line.slice(11), 'base64')
            .toString()
            .split('\u0000');
          if (options.rejectAuth === true) send('535 5.7.8 Authentication credentials invalid');
          else {
            current.authUser = user;
            current.authPass = pass;
            send('235 2.7.0 Authentication successful');
          }
        } else if (/^AUTH LOGIN/i.test(line)) {
          authStep = 'user';
          send('334 VXNlcm5hbWU6');
        } else if (/^MAIL FROM:/i.test(line)) {
          current.from = line.slice(10).trim();
          send('250 2.1.0 ok');
        } else if (/^RCPT TO:/i.test(line)) {
          if (options.rejectRcpt === true) send('550 5.1.1 No such user here');
          else if (tempFailures < (options.tempFailRcpt ?? 0)) {
            tempFailures += 1;
            send('450 4.2.0 Try again later');
          } else {
            current.to.push(line.slice(8).trim());
            send('250 2.1.5 ok');
          }
        } else if (/^DATA/i.test(line)) {
          inData = true;
          data = '';
          send('354 end with <CRLF>.<CRLF>');
        } else if (/^QUIT/i.test(line)) {
          send('221 bye');
          socket.end();
        } else if (/^RSET/i.test(line) || /^NOOP/i.test(line)) {
          send('250 ok');
        } else send('502 5.5.2 command not recognized');
      }
    });
  };
  const server: Server =
    options.tls === undefined
      ? createServer(onConnection)
      : createTlsServer(options.tls, onConnection);

  await new Promise<void>((resolve) => server.listen(0, options.listenOn ?? '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');

  return {
    port: address.port,
    transcript,
    mails,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => {
          resolve();
        });
      }),
  };
}
