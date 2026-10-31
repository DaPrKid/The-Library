import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { sendMail, __testing } from '../server/smtp.js';

/** A tiny SMTP server that records what the client actually said. */
function fakeServer() {
  const received = { commands: [], data: '' };
  const server = net.createServer((socket) => {
    socket.write('220 fake.local ESMTP\r\n');
    let buffer = '';
    let inData = false;
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let index;
      while ((index = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            socket.write('250 2.0.0 queued\r\n');
          } else {
            received.data += `${line}\n`;
          }
          continue;
        }
        received.commands.push(line);
        if (/^EHLO/i.test(line)) socket.write('250-fake.local\r\n250-AUTH PLAIN LOGIN\r\n250 SIZE 1024\r\n');
        else if (/^AUTH PLAIN /i.test(line)) socket.write('235 2.7.0 authenticated\r\n');
        else if (/^MAIL FROM/i.test(line) || /^RCPT TO/i.test(line)) socket.write('250 2.1.0 ok\r\n');
        else if (/^DATA/i.test(line)) { inData = true; socket.write('354 send it\r\n'); }
        else if (/^QUIT/i.test(line)) { socket.write('221 bye\r\n'); socket.end(); }
        else socket.write('250 ok\r\n');
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, received, port: server.address().port }));
  });
}

test('sends a message over plain SMTP, authenticating when a user is set', async () => {
  const { server, received, port } = await fakeServer();
  try {
    const result = await sendMail({
      host: '127.0.0.1', port, user: 'reader', pass: 'secret',
      from: 'shelfarr@example.test', to: 'kindle@example.test',
      subject: 'A Book', text: 'Here it is.',
    });
    assert.equal(result.ok, true);
    assert.ok(received.commands.some((line) => /^AUTH PLAIN /i.test(line)));
    assert.ok(received.commands.some((line) => line === 'MAIL FROM:<shelfarr@example.test>'));
    assert.ok(received.commands.some((line) => line === 'RCPT TO:<kindle@example.test>'));
    assert.match(received.data, /^Subject: =\?UTF-8\?B\?/m);
    assert.match(received.data, /Content-Type: text\/plain/);
  } finally {
    server.close();
  }
});

test('builds a multipart body with an attachment', () => {
  const body = __testing.mimeBody({
    from: 'a@b.test', to: ['c@d.test'], subject: 'Book', text: 'hello',
    attachments: [{ name: 'Book.epub', mime: 'application/epub+zip', data: Buffer.from('EPUB') }],
  });
  assert.match(body, /multipart\/mixed; boundary=/);
  assert.match(body, /Content-Disposition: attachment; filename="Book.epub"/);
  assert.match(body, /Content-Type: application\/epub\+zip/);
  assert.ok(body.includes(Buffer.from('EPUB').toString('base64')));
});

test('reports a failure when the server rejects the recipient', async () => {
  const server = net.createServer((socket) => {
    socket.write('220 fake.local\r\n');
    socket.on('data', (chunk) => {
      const line = chunk.toString('utf8');
      if (/^EHLO/i.test(line)) socket.write('250 fake.local\r\n');
      else if (/^MAIL FROM/i.test(line)) socket.write('250 ok\r\n');
      else if (/^RCPT TO/i.test(line)) socket.write('550 no such user\r\n');
      else socket.write('250 ok\r\n');
    });
  });
  const port = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
  try {
    await assert.rejects(
      () => sendMail({ host: '127.0.0.1', port, from: 'a@b.test', to: 'nobody@example.test', subject: 'x' }),
      /SMTP RCPT failed \(550\)/
    );
  } finally {
    server.close();
  }
});

test('validates its inputs', async () => {
  await assert.rejects(() => sendMail({ host: '', to: 'a@b.test', subject: 'x' }), /No SMTP host/);
  await assert.rejects(() => sendMail({ host: '127.0.0.1', port: 1, to: '', subject: 'x' }), /No recipient/);
});
