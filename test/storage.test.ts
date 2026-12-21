// Parsing, storage and Maildrop sync checks. Run: npm test
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import * as db from '../lib/server/db.ts'
import * as mail from '../lib/server/mail.ts'
import type { MaildropSource } from '../lib/server/maildrop.ts'
import { resetThrottle, syncAddress } from '../lib/server/sync.ts'

const RAW = [
  'From: Alice <alice@sender.com>',
  'To: test@maildrop.cc',
  'Subject: Hello',
  'Date: Mon, 21 Dec 2026 10:00:00 +0000',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="b1"',
  '',
  '--b1',
  'Content-Type: multipart/alternative; boundary="b2"',
  '',
  '--b2',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'plain body',
  '--b2',
  'Content-Type: text/html; charset=utf-8',
  '',
  '<p>html body</p>',
  '--b2--',
  '--b1',
  'Content-Type: application/octet-stream',
  'Content-Disposition: attachment; filename="file.bin"',
  'Content-Transfer-Encoding: base64',
  '',
  'AAFkYXRh',
  '--b1--',
  '',
].join('\r\n')

const bytes = (s: string) => new TextEncoder().encode(s)

function fakeMaildrop(messages: Record<string, { date: string; raw: string }>): MaildropSource & { fetched: string[] } {
  const fetched: string[] = []
  return {
    fetched,
    async inbox() {
      return Object.entries(messages).map(([id, m]) => ({ id, date: m.date }))
    },
    async raw(_mailbox, id) {
      fetched.push(id)
      return messages[id]?.raw ?? null
    },
  }
}

test('parse', async () => {
  const parsed = await mail.parse(bytes(RAW))
  assert.deepEqual(mail.senderAndSubject(parsed), ['alice@sender.com', 'Hello'])
  assert.equal(mail.snippet(parsed), 'plain body')
  const htmlOnly = await mail.parse(bytes('Content-Type: text/html\r\n\r\n<style>p{}</style><p>Hi&amp;  <b>there</b></p>\r\n'))
  assert.equal(mail.snippet(htmlOnly), 'Hi& there')
  const data = mail.toJson(parsed)
  assert.deepEqual(data.from, { name: 'Alice', address: 'alice@sender.com' })
  assert.equal(data.text?.trim(), 'plain body')
  assert.equal(data.html?.trim(), '<p>html body</p>')
  assert.equal(data.date, '2026-12-21T10:00:00.000Z')
  assert.deepEqual(data.attachments, [{ filename: 'file.bin', size: 6 }])
  assert.deepEqual(mail.attachment(parsed, 0), ['file.bin', new Uint8Array([0, 1, 100, 97, 116, 97])])
  assert.equal(mail.attachment(parsed, 1), null)
  assert.equal(mail.attachment(parsed, -1), null)
})

test('storage, accounts, labels and sync', async () => {
  db.reset(join(mkdtempSync(join(tmpdir(), 'tempmail-')), 'test.db'))
  resetThrottle()
  const now = Date.now()
  const recent = new Date(now - 60_000).toISOString()
  const old = new Date(now - 3 * 86_400_000).toISOString()

  // Sync copies new mail once, skips expired guest mail and keeps deleted mail deleted.
  const source = fakeMaildrop({ a1: { date: recent, raw: RAW }, a2: { date: old, raw: RAW } })
  await syncAddress('Test@maildrop.cc', source, now)
  const [row] = db.inbox('test@maildrop.cc')
  assert.equal(db.inbox('test@maildrop.cc').length, 1)
  assert.equal(row.subject, 'Hello')
  assert.equal(row.sender, 'alice@sender.com')
  assert.equal(row.received_at, Date.parse(recent))
  assert.deepEqual(source.fetched, ['a1'])
  await syncAddress('test@maildrop.cc', source, now + 1000) // Throttled.
  await syncAddress('test@maildrop.cc', source, now + 20_000)
  assert.deepEqual(source.fetched, ['a1'])
  db.deleteMessage(row.id)
  resetThrottle()
  await syncAddress('test@maildrop.cc', source, now + 40_000)
  assert.equal(db.inbox('test@maildrop.cc').length, 0)

  // A failed fetch is retried on the next sync.
  const flaky = fakeMaildrop({ b1: { date: recent, raw: RAW } })
  const realRaw = flaky.raw
  flaky.raw = async () => {
    throw new Error('down')
  }
  resetThrottle()
  await syncAddress('flaky@maildrop.cc', flaky, now)
  assert.equal(db.inbox('flaky@maildrop.cc').length, 0)
  flaky.raw = realRaw
  resetThrottle()
  await syncAddress('flaky@maildrop.cc', flaky, now)
  assert.equal(db.inbox('flaky@maildrop.cc').length, 1)

  // Saved addresses: one owner, their mail survives cleanup, and it shows in All mail.
  const raw = bytes(RAW)
  const keep = db.insert({ address: 'test@maildrop.cc', sender: 'a@x.com', subject: 'Hello', raw, snippet: '' })
  assert.deepEqual(db.message(keep)?.raw, raw)
  const alice = db.createUser('alice@x.com', 'hash')!
  const bob = db.createUser('bob@x.com', 'hash')!
  assert.equal(db.createUser('alice@x.com', 'hash'), null)
  db.insert({ address: 'guest@maildrop.cc', sender: 's@x.com', subject: 'Guest mail', raw, snippet: '' })
  assert.ok(db.claim('test@maildrop.cc', alice) && db.claim('test@maildrop.cc', alice))
  assert.ok(!db.claim('test@maildrop.cc', bob))
  assert.equal(db.owner('TEST@maildrop.cc'), alice)
  assert.equal(db.owner('guest@maildrop.cc'), null)
  assert.deepEqual(db.allMessages(alice).map((m) => m.address), ['test@maildrop.cc'])
  assert.deepEqual(db.allMessages(bob), [])
  assert.equal(db.deleteOlderThan(0), 0)
  assert.equal(db.deleteOlderThan(Date.now() + 10_000), 2) // Only guest mail: guest@ and flaky@.
  assert.equal(db.inbox('test@maildrop.cc').length, 1)

  const sid = db.createSession(alice, 2 ** 52, '1.2.3.4', 'test')
  assert.deepEqual(db.sessionUser(sid), { id: alice, email: 'alice@x.com' })
  db.revokeSession(sid)
  assert.equal(db.sessionUser(sid), null)
  assert.equal(db.sessionUser(db.createSession(alice, 0, null, null)), null) // Expired.

  // Labels: per user, unique names, filter All mail, gone with the message.
  const work = db.createLabel(alice, 'Work')!
  assert.equal(db.createLabel(alice, 'Work'), null)
  assert.ok(db.createLabel(bob, 'Work'))
  assert.equal(db.labelOwner(work.id), alice)
  db.setLabel([keep], work.id, true)
  db.setLabel([keep], work.id, true)
  assert.deepEqual(db.allMessages(alice, work.id).map((m) => m.id), [keep])
  assert.deepEqual(db.inbox('test@maildrop.cc', alice)[0].labels, [work.id])
  assert.deepEqual(db.messageAddresses([keep, 'missing']), new Map([[keep, 'test@maildrop.cc']]))
  db.setLabel([keep], work.id, false)
  assert.deepEqual(db.allMessages(alice, work.id), [])
  db.setLabel([keep], work.id, true)
  assert.ok(db.deleteLabel(alice, work.id))
  assert.ok(!db.deleteLabel(alice, work.id))
  assert.deepEqual(db.inbox('test@maildrop.cc', alice)[0].labels, [])

  assert.ok(!db.deleteAddress('test@maildrop.cc', bob))
  assert.ok(db.deleteAddress('test@maildrop.cc', alice))
  assert.deepEqual(db.addresses(alice), [])
  assert.deepEqual(db.inbox('test@maildrop.cc'), [])
})
