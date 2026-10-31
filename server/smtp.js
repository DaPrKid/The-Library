// A small SMTP client.
//
// Shelfarr ships with almost no dependencies, and email is optional, so rather
// than pull in a mail library this speaks the few SMTP commands it needs:
// EHLO, STARTTLS, AUTH PLAIN/LOGIN, MAIL/RCPT/DATA. It supports implicit TLS
// (port 465) and STARTTLS (587), which covers the providers people actually use.
import net from 'node:net';
import tls from 'node:tls';
import os from 'node:os';

const CRLF = '\r\n';

class SmtpError extends Error {}

function readReply(socket) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const finish = (fn) => {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
      fn();
    };
    const onError = (err) => finish(() => reject(err));
    const onClose = () => finish(() => reject(new SmtpError('SMTP connection closed')));
    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = [];
      let index;
      while ((index = buffer.indexOf(CRLF)) >= 0) {
        lines.push(buffer.slice(0, index));
        buffer = buffer.slice(index + CRLF.length);
      }
      // A reply is complete at the first line whose code is followed by a space
      // (multi-line replies use `250-`).
      const end = lines.findIndex((line) => /^\d{3}(?:\s|$)/.test(line));
      if (end === -1) return;
      const reply = lines.slice(0, end + 1);
      const code = Number(reply[end].slice(0, 3));
      finish(() => resolve({ code, lines: reply, text: reply.join('\n') }));
    };
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}

class Connection {
  constructor(socket, host) {
    this.socket = socket;
    this.host = host;
  }

  async read() {
    return readReply(this.socket);
  }

  async command(line, expect = [250]) {
    this.socket.write(`${line}${CRLF}`);
    const reply = await this.read();
    if (!expect.includes(reply.code)) {
      throw new SmtpError(`SMTP ${line.split(' ')[0]} failed (${reply.code}): ${reply.text.split('\n').pop()}`);
    }
    return reply;
  }

  async upgrade() {
    await this.command('STARTTLS', [220]);
    this.socket = await new Promise((resolve, reject) => {
      const secure = tls.connect({ socket: this.socket, servername: this.host }, () => resolve(secure));
      secure.once('error', reject);
    });
  }

  close() {
    try { this.socket.end(); } catch { /* already gone */ }
  }
}

function connect({ host, port, secure }) {
  return new Promise((resolve, reject) => {
    const socket = secure
      ? tls.connect({ host, port, servername: host }, () => resolve(socket))
      : net.connect({ host, port }, () => resolve(socket));
    socket.setTimeout(20000, () => {
      socket.destroy();
      reject(new SmtpError(`SMTP connection to ${host}:${port} timed out`));
    });
    socket.once('error', reject);
  });
}

const encodeHeader = (value = '') => `=?UTF-8?B?${Buffer.from(String(value), 'utf8').toString('base64')}?=`;

function mimeBody({ from, to, subject, text, attachments = [] }) {
  const boundary = `shelfarr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const headers = [
    `From: ${from}`,
    `To: ${Array.isArray(to) ? to.join(', ') : to}`,
    `Subject: ${encodeHeader(subject)}`,
    'MIME-Version: 1.0',
  ];

  if (!attachments.length) {
    return [
      ...headers,
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(String(text || ''), 'utf8').toString('base64').replace(/(.{76})/g, `$1${CRLF}`),
    ].join(CRLF);
  }

  const parts = [
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(String(text || ''), 'utf8').toString('base64').replace(/(.{76})/g, `$1${CRLF}`),
  ];
  for (const file of attachments) {
    parts.push(
      `--${boundary}`,
      `Content-Type: ${file.mime || 'application/octet-stream'}; name="${file.name}"`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="${file.name}"`,
      '',
      Buffer.from(file.data).toString('base64').replace(/(.{76})/g, `$1${CRLF}`)
    );
  }
  parts.push(`--${boundary}--`, '');

  return [
    ...headers,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    ...parts,
  ].join(CRLF);
}

/**
 * Sends one message. Throws on any SMTP failure so the caller can report it.
 * `secure` forces implicit TLS; otherwise STARTTLS is used when offered.
 */
export async function sendMail({
  host, port = 587, secure = false, user = '', pass = '', from, to, subject, text = '', attachments = [],
}) {
  if (!host) throw new SmtpError('No SMTP host configured');
  const recipients = (Array.isArray(to) ? to : String(to || '').split(','))
    .map((r) => r.trim()).filter(Boolean);
  if (!recipients.length) throw new SmtpError('No recipient configured');
  const sender = from || user || `shelfarr@${os.hostname()}`;

  const useTls = secure || Number(port) === 465;
  let conn = new Connection(await connect({ host, port: Number(port), secure: useTls }), host);
  try {
    const greeting = await conn.read();
    if (greeting.code !== 220) throw new SmtpError(`SMTP greeting failed (${greeting.code})`);

    let ehlo = await conn.command(`EHLO ${os.hostname()}`, [250]);
    if (!useTls && /STARTTLS/i.test(ehlo.text)) {
      await conn.upgrade();
      ehlo = await conn.command(`EHLO ${os.hostname()}`, [250]);
    }

    if (user) {
      const mechanisms = /AUTH[^\n]*/i.exec(ehlo.text)?.[0] || '';
      if (/PLAIN/i.test(mechanisms)) {
        const token = Buffer.from(`\0${user}\0${pass}`, 'utf8').toString('base64');
        await conn.command(`AUTH PLAIN ${token}`, [235]);
      } else {
        await conn.command('AUTH LOGIN', [334]);
        await conn.command(Buffer.from(user, 'utf8').toString('base64'), [334]);
        await conn.command(Buffer.from(pass, 'utf8').toString('base64'), [235]);
      }
    }

    await conn.command(`MAIL FROM:<${sender}>`, [250]);
    for (const recipient of recipients) await conn.command(`RCPT TO:<${recipient}>`, [250, 251]);
    await conn.command('DATA', [354]);

    const body = mimeBody({ from: sender, to: recipients, subject, text, attachments })
      .split(CRLF).map((line) => (line.startsWith('.') ? `.${line}` : line)).join(CRLF);
    conn.socket.write(`${body}${CRLF}.${CRLF}`);
    const done = await conn.read();
    if (done.code !== 250) throw new SmtpError(`Message rejected (${done.code}): ${done.text.split('\n').pop()}`);
    conn.socket.write(`QUIT${CRLF}`);
    return { ok: true, recipients };
  } finally {
    conn.close();
  }
}

export const __testing = { mimeBody, SmtpError };
