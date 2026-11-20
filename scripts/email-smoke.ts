// Tests for the read-only Email module against a mock IMAP server (scripts/imap-mock.ts) and a
// temp database:   npm run test:email
// Never contacts Gmail.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../src/shared/db/index.ts'
import {
  DpapiCredentialStore,
  EmailService,
  ImapReadOnlyError,
  MemoryCredentialStore,
  assertReadOnly,
  bodyParts,
  countRemoteImages,
  decodeQuotedPrintable,
  decodeWords,
  emailSrcDoc,
  filterEmails,
  gmailUrl,
  htmlToText,
  imapServerFromEnv,
  makePreview,
  normalizeAccountInput,
  parseBodyStructure,
  parseInternalDate,
  sanitizeEmailHtml,
  splitResponse,
  tokenize,
  uidSet,
  type EmailSummary
} from '../src/shared/email/index.ts'
import { b64, startMockImap, type MockMessage } from './imap-mock.ts'

const dir = mkdtempSync(join(tmpdir(), 'forge-desk-email-'))

// ---------------------------------------------------------------- pure helpers
// read-only guard
for (const ok of ['CAPABILITY', 'LOGIN "a" "b"', 'LIST "" "*"', 'EXAMINE "INBOX"', 'UID SEARCH X-GM-RAW "x"', 'UID FETCH 1:3 (UID FLAGS BODY.PEEK[1]<0.100>)', 'LOGOUT', 'NOOP']) {
  assert.doesNotThrow(() => assertReadOnly(ok), ok)
}
for (const bad of [
  'SELECT INBOX',
  'UID STORE 1 +FLAGS (\\Seen)',
  'STORE 1 +FLAGS (\\Deleted)',
  'UID COPY 1 Trash',
  'UID MOVE 1 Trash',
  'EXPUNGE',
  'APPEND INBOX {3}',
  'CREATE x',
  'DELETE x',
  'RENAME a b',
  'CLOSE',
  'UID FETCH 1 (BODY[])',
  'UID FETCH 1 (UID BODY[1])',
  'UID FETCH 1 RFC822',
  'UID FETCH 1 (RFC822.TEXT)',
  'UID EXPUNGE 1',
  'SUBSCRIBE x'
]) {
  assert.throws(() => assertReadOnly(bad), ImapReadOnlyError, bad)
}
assert.doesNotThrow(() => assertReadOnly('UID FETCH 1 (RFC822.SIZE)'))
assert.equal(uidSet([5, 1, 2, 3, 9, 10, 2]), '1:3,5,9:10')

// response splitting with literals + tokenizing
{
  const raw = Buffer.from('* 1 FETCH (UID 7 BODY[HEADER.FIELDS (FROM)]<0> {5}\r\nab\r\nc X-GM-LABELS ("\\\\Important" Work) FLAGS (\\Seen))\r\nF1 OK\r\n')
  const r = splitResponse(raw)!
  assert.ok(r)
  const v = tokenize(r.parts)
  assert.equal(v[0], '*')
  const items = v[3] as unknown[]
  assert.equal(items[2], 'BODY[HEADER.FIELDS (FROM)]<0>')
  assert.ok(Buffer.isBuffer(items[3]))
  assert.equal((items[3] as Buffer).toString(), 'ab\r\nc')
  assert.deepEqual(items[5], ['\\Important', 'Work'])
  assert.deepEqual(items[7], ['\\Seen'])
  assert.equal(splitResponse(raw.subarray(0, 50)), null, 'incomplete literal waits for more data')
}

// MIME
assert.equal(decodeWords('=?UTF-8?B?SGVsbG8g8J+Riw==?= =?UTF-8?Q?w=C3=B6rld?='), 'Hello 👋wörld')
assert.equal(decodeWords('=?iso-8859-1?Q?Caf=E9_ouvert?='), 'Café ouvert')
assert.equal(decodeWords('plain'), 'plain')
assert.equal(decodeQuotedPrintable('caf=C3=A9 =\r\nsoft').toString('utf8'), 'café soft')
assert.equal(htmlToText('<html><head><style>p{}</style></head><body><p>Hi&nbsp;there</p><p>A &amp; B&#33;</p></body></html>'), 'Hi there\nA & B!')
assert.equal(makePreview('  a\n\n b‌ c  '), 'a b c')
assert.equal(makePreview('x'.repeat(300)).length, 200)
assert.equal(parseInternalDate('17-Jul-1996 02:44:25 -0700'), '1996-07-17T09:44:25.000Z')
{
  const v = tokenize([
    '((("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "QUOTED-PRINTABLE" 120 4 NIL NIL NIL NIL)("TEXT" "HTML" ("CHARSET" "UTF-8") NIL NIL "BASE64" 300 5 NIL NIL NIL NIL) "ALTERNATIVE" NIL NIL NIL NIL)("APPLICATION" "PDF" ("NAME" "a.pdf") NIL NIL "BASE64" 999 NIL ("ATTACHMENT" ("FILENAME" "invoice.pdf")) NIL NIL) "MIXED" NIL NIL NIL NIL)'
  ])
  const parts = parseBodyStructure(v[0] as never)
  assert.deepEqual(
    parts.map((p) => [p.part, p.type, p.encoding, p.attachment, p.filename]),
    [
      ['1.1', 'text/plain', 'quoted-printable', false, null],
      ['1.2', 'text/html', 'base64', false, null],
      ['2', 'application/pdf', 'base64', true, 'invoice.pdf']
    ]
  )
  assert.equal(bodyParts(parts).text?.part, '1.1')
  assert.equal(bodyParts(parts).html?.part, '1.2')
}

// sanitizer + srcdoc
{
  const dirty =
    '<p onclick="steal()">Hi <a href="javascript:alert(1)">x</a> <a href="https://ok.example/">ok</a></p>' +
    '<script>alert(1)</script><iframe src="https://evil"></iframe><img src="https://track.example/p.gif" onerror="x()">' +
    '<form action="https://evil"><input name="pw"></form><meta http-equiv="refresh" content="0;url=https://evil">' +
    '<img src="data:image/png;base64,AAAA"><a href="data:text/html,<script>">d</a><style>@import url(https://evil/x.css); p{color:red}</style>'
  const clean = sanitizeEmailHtml(dirty)
  for (const bad of ['onclick', 'javascript:', '<script', '<iframe', 'onerror', '<form', '<input', '<meta', '@import', 'data:text/html']) {
    assert.ok(!clean.toLowerCase().includes(bad.toLowerCase()), `sanitized html still has ${bad}: ${clean}`)
  }
  assert.ok(clean.includes('href="https://ok.example/"'))
  assert.ok(clean.includes('src="data:image/png;base64,AAAA"'))
  assert.ok(clean.includes('p{color:red}'))
  assert.equal(countRemoteImages(clean), 1)
  const doc = emailSrcDoc(clean)
  assert.match(doc, /default-src 'none'/)
  assert.match(doc, /img-src data:;/, 'remote images blocked by default')
  assert.match(emailSrcDoc(clean, { remoteImages: true }), /img-src data: https: http:;/)
}

// account input
assert.deepEqual(normalizeAccountInput({ address: ' Matt@Gmail.com ', appPassword: 'abcd efgh ijkl mnop' }), {
  address: 'matt@gmail.com',
  appPassword: 'abcdefghijklmnop'
})
assert.throws(() => normalizeAccountInput({ address: 'nope', appPassword: 'abcdefghijklmnop' }), /Gmail address/)
assert.throws(() => normalizeAccountInput({ address: 'a@b.co', appPassword: '' }), /app password/)
assert.throws(() => normalizeAccountInput({ address: 'a@b.co', appPassword: 'short' }), /app password/)

// server config: TLS to Gmail by default, plain TCP only to loopback
assert.deepEqual(imapServerFromEnv({}), { host: 'imap.gmail.com', port: 993, secure: true })
assert.throws(() => imapServerFromEnv({ FORGE_DESK_IMAP_HOST: 'evil.example', FORGE_DESK_IMAP_INSECURE: '1' }), /local test server/)
assert.equal(imapServerFromEnv({ FORGE_DESK_IMAP_HOST: '127.0.0.1', FORGE_DESK_IMAP_PORT: '1143', FORGE_DESK_IMAP_INSECURE: '1' }).secure, false)

assert.equal(gmailUrl('me@gmail.com', '1234567890'), 'https://mail.google.com/mail/u/?authuser=me%40gmail.com#all/499602d2')

// ---------------------------------------------------------------- against the mock server
const USER = 'matt@gmail.com'
const PASS = 'abcdefghijklmnop'
const t = (iso: string): Date => new Date(iso)
const messages: MockMessage[] = [
  {
    uid: 101,
    msgId: '1700000000000000101',
    threadId: '1700000000000000101',
    from: { name: 'Mom', address: 'mom@example.com' },
    to: [{ name: 'Matt', address: USER }],
    subject: 'Dinner Sunday?',
    date: t('2026-11-18T18:00:00Z'),
    flags: [],
    labels: ['\\Inbox', '\\Important'],
    category: 'primary',
    parts: [{ type: 'text/plain', charset: 'utf-8', encoding: 'quoted-printable', body: 'Are you free for dinner on Sunday? We=E2=80=99re making lasagne.\r\nLove, Mom' }]
  },
  {
    uid: 102,
    msgId: '1700000000000000102',
    threadId: '1700000000000000100',
    from: { name: '=?UTF-8?Q?Caf=C3=A9_Shop?=', address: 'news@cafe.example' },
    subject: '=?UTF-8?B?NTAlIG9mZiDimJU=?=',
    date: t('2026-11-18T12:00:00Z'),
    flags: ['\\Seen'],
    labels: ['\\Inbox'],
    category: 'promotions',
    parts: [
      { type: 'text/html', charset: 'utf-8', encoding: 'base64', body: b64('<html><head><style>.x{}</style></head><body><p>Half price coffee</p><img src="https://track.cafe.example/open.gif"><script>alert(1)</script></body></html>') }
    ]
  },
  {
    uid: 103,
    msgId: '1700000000000000103',
    threadId: '1700000000000000103',
    from: { name: 'Bandmate', address: 'band@example.com' },
    subject: 'Tagged you in a photo',
    date: t('2026-11-17T09:00:00Z'),
    flags: [],
    labels: ['\\Inbox'],
    category: 'social',
    parts: [{ type: 'text/plain', charset: 'iso-8859-1', encoding: 'quoted-printable', body: 'Voil=E0 the photo' }]
  },
  {
    uid: 104,
    msgId: '1700000000000000104',
    threadId: '1700000000000000104',
    from: { name: 'Bank', address: 'alerts@bank.example' },
    subject: 'Your statement is ready',
    date: t('2026-11-16T09:00:00Z'),
    flags: ['\\Seen', '\\Flagged'],
    labels: ['\\Important'],
    category: 'updates',
    inbox: false, // archived, but starred + important
    parts: [
      { type: 'text/plain', charset: 'utf-8', body: 'See attached.' },
      { type: 'text/html', charset: 'utf-8', body: '<p>See <b>attached</b>.</p>' },
      { type: 'application/pdf', encoding: 'base64', body: b64('%PDF-1.4 fake'), filename: 'statement.pdf', disposition: 'attachment' }
    ]
  },
  {
    uid: 105,
    msgId: '1700000000000000105',
    threadId: '1700000000000000105',
    from: { name: 'Forum', address: 'digest@forum.example' },
    subject: 'Weekly digest',
    date: t('2026-11-15T09:00:00Z'),
    flags: [],
    labels: ['\\Inbox'],
    category: 'forums',
    parts: [{ type: 'text/plain', body: 'Top threads this week' }]
  },
  {
    uid: 106,
    msgId: '1700000000000000106',
    threadId: '1700000000000000106',
    from: { name: 'Old friend', address: 'old@example.com' },
    subject: 'Older primary mail',
    date: t('2026-11-01T09:00:00Z'),
    flags: ['\\Seen'],
    labels: ['\\Inbox'],
    category: 'primary',
    parts: [{ type: 'text/plain', body: 'Long time no see' }]
  }
]
// UIDs ascend with arrival in Gmail; make the newest the highest UID like Gmail does.
for (const m of messages) m.uid = 1000 - m.uid

const mock = await startMockImap({ user: USER, pass: PASS, messages })
const server = { host: '127.0.0.1', port: mock.port, secure: false }
const db = openDatabase(join(dir, 'test.db'))
try {
  let clock = new Date('2026-11-19T10:00:00Z')
  const creds = new MemoryCredentialStore()
  const svc = new EmailService(db, { credentials: creds, server, now: () => clock })

  // not configured
  let list = await svc.getList()
  assert.equal(list.configured, false)
  assert.equal(list.messages.length, 0)
  assert.deepEqual((await svc.sync()).ok, false)
  await assert.rejects(svc.testAccount(), /No Gmail account/)

  // wrong password: friendly error, nothing saved
  await assert.rejects(svc.saveAccount({ address: USER, appPassword: 'wrongwrongwrong1' }), /rejected the address or app password/)
  assert.equal(await creds.load(), null)

  // test + save
  assert.deepEqual(await svc.testAccount({ address: USER, appPassword: 'abcd efgh ijkl mnop' }), {
    ok: true,
    address: USER,
    mailbox: '[Gmail]/All Mail'
  })
  assert.deepEqual(await svc.saveAccount({ address: USER.toUpperCase(), appPassword: PASS }), { address: USER })

  // first sync
  const res = await svc.sync()
  assert.deepEqual(res, { ok: true, newMessages: 6 })
  list = await svc.getList()
  assert.equal(list.configured, true)
  assert.equal(list.address, USER)
  assert.equal(list.error, null)
  assert.equal(list.offline, false)
  assert.equal(list.lastSyncAt, clock.toISOString())
  // newest first
  assert.deepEqual(
    list.messages.map((m) => m.subject),
    ['Dinner Sunday?', '50% off ☕', 'Tagged you in a photo', 'Your statement is ready', 'Weekly digest', 'Older primary mail']
  )
  const byId = new Map(list.messages.map((m) => [m.id, m]))
  const mom = byId.get('1700000000000000101')!
  assert.deepEqual(
    { ...mom },
    {
      id: '1700000000000000101',
      threadId: '1700000000000000101',
      fromName: 'Mom',
      fromAddress: 'mom@example.com',
      subject: 'Dinner Sunday?',
      preview: 'Are you free for dinner on Sunday? We’re making lasagne. Love, Mom',
      date: '2026-11-18T18:00:00.000Z',
      unread: true,
      starred: false,
      important: true,
      hasAttachments: false,
      categories: ['primary', 'important']
    }
  )
  const cafe = byId.get('1700000000000000102')!
  assert.equal(cafe.fromName, 'Café Shop')
  assert.equal(cafe.preview, 'Half price coffee')
  assert.equal(cafe.unread, false)
  assert.deepEqual(cafe.categories, ['promotions'])
  assert.equal(byId.get('1700000000000000103')!.preview, 'Voilà the photo')
  const bank = byId.get('1700000000000000104')!
  assert.deepEqual(bank.categories, ['starred', 'important'], 'archived mail only under Starred/Important')
  assert.equal(bank.hasAttachments, true)
  assert.equal(bank.starred, true)
  // counts per tab (all of Gmail's, not just cached)
  const counts = Object.fromEntries(list.categories.map((c) => [c.category, [c.unread, c.total]]))
  assert.deepEqual(counts, {
    primary: [1, 2],
    promotions: [0, 1],
    social: [1, 1],
    updates: [0, 0],
    forums: [1, 1],
    starred: [0, 1],
    important: [1, 2]
  })

  // search within loaded mail
  assert.deepEqual(filterEmails(list.messages, { query: 'LASAGNE mom' }).map((m) => m.subject), ['Dinner Sunday?'])
  assert.deepEqual(filterEmails(list.messages, { category: 'primary', unreadOnly: true }).map((m) => m.subject), ['Dinner Sunday?'])
  assert.equal(filterEmails(list.messages, { query: 'cafe.example' }).length, 1)

  // open a message: body read with BODY.PEEK, stays unread
  const full = await svc.getMessage('1700000000000000101')
  assert.equal(full.bodyError, undefined)
  assert.equal(full.text, 'Are you free for dinner on Sunday? We’re making lasagne.\r\nLove, Mom')
  assert.equal(full.html, null)
  assert.equal(full.to, `Matt <${USER}>`)
  assert.equal(full.gmailUrl, gmailUrl(USER, '1700000000000000101'))
  assert.ok(!messages.find((m) => m.msgId === '1700000000000000101')!.flags.includes('\\Seen'), 'still unread in Gmail')
  const html = await svc.getMessage('1700000000000000102')
  assert.ok(html.html!.includes('Half price coffee'))
  assert.ok(!html.html!.includes('<script'))
  assert.equal(html.text, 'Half price coffee')
  const stmt = await svc.getMessage('1700000000000000104')
  assert.equal(stmt.text, 'See attached.')
  assert.equal(stmt.html, '<p>See <b>attached</b>.</p>')
  assert.deepEqual(stmt.attachments, [{ name: 'statement.pdf', type: 'application/pdf', size: Buffer.byteLength(b64('%PDF-1.4 fake')) }])
  await assert.rejects(svc.getMessage('999'), /No email with id/)
  await assert.rejects(svc.getMessage('1 OR x'), /Not an email id/)

  // second sync: flags refresh, only new messages get headers
  messages.find((m) => m.msgId === '1700000000000000101')!.flags.push('\\Seen') // read in Gmail
  messages.push({
    uid: 1000,
    msgId: '1700000000000000107',
    threadId: '1700000000000000107',
    from: { name: 'Boss', address: 'boss@work.example' },
    subject: 'Quick question',
    date: t('2026-11-19T09:30:00Z'),
    flags: [],
    labels: ['\\Inbox'],
    category: 'primary',
    parts: [{ type: 'text/plain', body: 'Got a minute?' }]
  })
  mock.commands.length = 0
  clock = new Date('2026-11-19T10:05:00Z')
  assert.deepEqual(await svc.sync(), { ok: true, newMessages: 1 })
  const headerFetches = mock.commands.filter((c) => c.includes('ENVELOPE'))
  assert.deepEqual(headerFetches, ['UID FETCH 1000 (UID INTERNALDATE ENVELOPE BODYSTRUCTURE)'])
  list = await svc.getList()
  assert.equal(list.messages[0].subject, 'Quick question')
  assert.equal(list.messages.find((m) => m.id === '1700000000000000101')!.unread, false)
  assert.equal(list.categories[0].unread, 1)

  // per-tab limit: only the newest N are cached; mail that falls out of every tab is dropped
  const small = new EmailService(db, { credentials: creds, server, perCategory: 1, now: () => clock })
  await small.sync()
  list = await small.getList()
  assert.deepEqual(filterEmails(list.messages, { category: 'primary' }).map((m) => m.subject), ['Quick question'])
  assert.ok(!list.messages.some((m) => m.subject === 'Older primary mail'))
  assert.equal(list.categories[0].total, 3, 'total still counts everything in Gmail')
  await svc.sync()

  // concurrent syncs share one run
  mock.commands.length = 0
  const [a, b] = await Promise.all([svc.sync(), svc.sync()])
  assert.equal(a, b)
  assert.equal(mock.commands.filter((c) => c.startsWith('EXAMINE')).length, 1)

  // UIDVALIDITY change: cache rebuilt
  mock.uidValidity = '2002'
  assert.equal((await svc.sync()).newMessages, 7)

  // MCP-style listing: refreshes when stale, filters, limits
  mock.commands.length = 0
  let mcp = await svc.listEmails({ category: 'primary', limit: 1 })
  assert.equal(mock.commands.length, 0, 'cache is fresh: no sync')
  assert.equal(mcp.category, 'primary')
  assert.equal(mcp.matching, 3)
  assert.deepEqual(mcp.messages.map((m: EmailSummary) => m.subject), ['Quick question'])
  clock = new Date('2026-11-19T10:20:00Z')
  mcp = await svc.listEmails({ unreadOnly: true })
  assert.ok(mock.commands.length > 0, 'stale cache: synced first')
  assert.deepEqual(mcp.messages.map((m: EmailSummary) => m.subject), ['Quick question'])
  await assert.rejects(svc.listEmails({ category: 'spam' as never }), /Unknown category/)

  // nothing but read-only commands ever reached the server, and nothing was marked read
  assert.deepEqual(mock.violations, [])
  assert.ok(!messages.find((m) => m.msgId === '1700000000000000105')!.flags.includes('\\Seen'))

  // offline: last good cache stays, error + offline flag; opening falls back to the preview
  await mock.close()
  clock = new Date('2026-11-19T10:30:00Z')
  const off = await svc.sync()
  assert.equal(off.ok, false)
  assert.match(off.error!, /Can’t reach Gmail|connection/i)
  list = await svc.getList()
  assert.equal(list.offline, true)
  assert.equal(list.messages.length, 7)
  assert.equal(list.lastSyncAt, '2026-11-19T10:20:00.000Z')
  const offMsg = await svc.getMessage('1700000000000000107')
  assert.equal(offMsg.text, 'Got a minute?')
  assert.ok(offMsg.bodyError)

  // removing the account clears the cache
  await svc.removeAccount()
  list = await svc.getList()
  assert.equal(list.configured, false)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM email_messages').get()!.n, 0)

  // DPAPI store (Windows): round trip, file holds no plain text
  if (process.platform === 'win32') {
    const file = join(dir, 'gmail-credentials.dpapi')
    const store = new DpapiCredentialStore(file)
    assert.equal(await store.load(), null)
    await store.save({ address: USER, appPassword: PASS })
    const onDisk = readFileSync(file, 'utf8')
    assert.ok(!onDisk.includes(PASS) && !onDisk.includes(USER))
    assert.ok(!Buffer.from(onDisk, 'base64').toString('latin1').includes(PASS))
    assert.deepEqual(await new DpapiCredentialStore(file).load(), { address: USER, appPassword: PASS })
    await store.clear()
    assert.equal(existsSync(file), false)
  }

  console.log('email smoke test passed')
} finally {
  db.close()
  await mock.close().catch(() => undefined)
  rmSync(dir, { recursive: true, force: true })
}
