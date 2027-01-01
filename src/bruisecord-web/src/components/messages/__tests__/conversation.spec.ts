import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

import ConversationView from '@/components/messages/ConversationView.vue'
import MessageText from '@/components/messages/MessageText.vue'
import type { MessageDto } from '@/lib/api'
import { parse } from '@/lib/messageText'
import { useAuthStore } from '@/stores/auth'
import { useMessagesStore } from '@/stores/messages'

const show = (text: string) => mount(MessageText, { props: { parts: parse(text) }, attachTo: document.createElement('div') })

describe('text from someone else', () => {
  it.each(['<img src=x onerror=alert(1)>', '<script>alert(1)</' + 'script>', '**<b onclick=x>**', '`<i>`', '```\n<svg onload=x>\n```'])('is never HTML: %s', (text) => {
    const w = show(text)
    expect(w.findAll('img, script, b, i, svg')).toHaveLength(0)
    expect(w.text()).toContain('<')
  })

  it.each(['javascript:alert(1)', 'data:text/html,x', 'file:///c:/x', 'ftp://x.y', 'mist://x', 'https://', 'JaVaScRiPt:https'])('has no link: %s', (text) => {
    expect(show(text).findAll('a')).toHaveLength(0)
  })

  it.each([
    ['see https://a.example/x.', 'https://a.example/x'],
    ['(https://a.example/x)', 'https://a.example/x'],
    ['https://a.example/Mist_(app)', 'https://a.example/Mist_(app)'],
    ['**https://a.example/b**', 'https://a.example/b'],
    ['https://a.example/a_b_c*d', 'https://a.example/a_b_c*d'],
    ['HTTP://a.example/', 'HTTP://a.example/'],
  ])('links only the address: %s', (text, address) => {
    const a = show(text).get('a')
    expect(a.text()).toBe(address)
    expect(a.attributes('href')).toBe(new URL(address).href)
    expect(a.attributes()).toMatchObject({ target: '_blank', rel: 'noopener noreferrer' })
  })

  it('shows bold, italic and code, and leaves the rest as it is', () => {
    const text = (t: string) => ({ kind: 'text', text: t })
    expect(parse('**a *b* c** _d_ `**e**`')).toEqual([
      { kind: 'bold', parts: [text('a '), { kind: 'italic', parts: [text('b')] }, text(' c')] },
      text(' '), { kind: 'italic', parts: [text('d')] },
      text(' '), { kind: 'code', text: '**e**' },
    ])
    expect(show('**a *b***').get('strong em').text()).toBe('b')
    for (const t of ['2 * 3 * 4', 'snake_case_name', '** a **', '5*3*2', '****', '__', '`', 'a\n  b']) expect(parse(t)).toEqual([text(t)])
  })

  it.each(['*'.repeat(2000), '**a'.repeat(666), '_a '.repeat(666), '`'.repeat(2000), 'https://('.repeat(222), '*a **b '.repeat(280)])('is fast whatever is typed', (text) => {
    const from = performance.now()
    parse(text)
    expect(performance.now() - from).toBeLessThan(200)
  })
})

describe('the messages', () => {
  const message = (seq: number, who: string, content: string, over: Partial<MessageDto> = {}): MessageDto => ({
    id: `m${seq}`, conversationId: 'c', seq, rev: seq, nonce: `n${seq}`, content, createdAt: '2026-12-31T10:00:00Z', editedAt: null, isDeleted: false,
    author: { id: who, username: who, displayName: null, avatarKey: null }, event: null, target: null, ...over,
  })
  let rows: MessageDto[]
  let calls: Array<[string, unknown]>
  let status: number

  beforeEach(() => {
    setActivePinia(createPinia())
    useAuthStore().user = { id: 'me', username: 'me', status: 'Online' } as never
    rows = [message(1, 'ann', 'hello'), message(2, 'me', 'mine')]
    calls = []
    status = 200
    vi.stubGlobal('fetch', async (path: string, init: { method: string; body?: string }) => {
      const body = init.body && JSON.parse(init.body)
      const reply = (code: number, x: unknown) => ({ ok: code < 400, status: code, statusText: '', text: async () => JSON.stringify(x) })
      if (init.method === 'GET') return reply(200, { rev: rows.length, more: false, reset: false, messages: path.includes('changes') ? rows : [...rows].reverse() })
      calls.push([init.method, body])
      if (status !== 200) return reply(status, { detail: 'Wait 3 seconds.' })
      if (init.method === 'DELETE') return { ok: true, status: 204, statusText: '', text: async () => '' }
      if (init.method === 'PATCH') return reply(200, { ...rows[1]!, content: body.content, rev: 3, editedAt: '2026-12-31T10:01:00Z' })
      rows.push(message(rows.length + 1, 'me', body.content, { nonce: body.nonce }))
      return reply(200, rows[rows.length - 1])
    })
    vi.stubGlobal('confirm', () => true)
  })
  enableAutoUnmount(afterEach)

  async function open(props = {}) {
    const w = mount(ConversationView, { props: { conversationId: 'c', title: '#general', ...props }, attachTo: document.body })
    await flushPromises()
    const write = async (text: string, key: Record<string, unknown> = { key: 'Enter' }) => {
      const box = w.get('textarea[name=message]')
      await box.setValue(text)
      await box.trigger('keydown', key)
      await flushPromises()
    }
    return { w, write, line: (seq: number) => w.get(`[data-message="${seq}"]`) }
  }

  it('sends with Enter, but not with Shift+Enter or while composing a word', async () => {
    const { w, write } = await open()
    await write('a', { key: 'Enter', shiftKey: true })
    await write('a', { key: 'Enter', isComposing: true })
    await write('   ')
    expect(calls).toEqual([])
    await write(' hi ')
    expect(calls).toMatchObject([['POST', { content: 'hi' }]])
    expect(w.get<HTMLTextAreaElement>('textarea[name=message]').element.value).toBe('')
    expect(w.get('[data-message="3"]').text()).toContain('hi')
    expect(w.findAll('[data-unsent]')).toHaveLength(0)
  })

  it('refuses more than 2000 characters and keeps them', async () => {
    const { w, write } = await open()
    await write('x'.repeat(2001))
    expect(calls).toEqual([])
    expect(w.text()).toContain('-1')
    expect(w.get<HTMLTextAreaElement>('textarea[name=message]').element.value).toHaveLength(2001)
  })

  it('keeps one that failed, says why, and can try again or drop it', async () => {
    const { w, write } = await open()
    status = 429
    await write('hi')
    expect(w.get('[data-unsent]').text()).toMatch(/hi.*Not sent. Wait 3 seconds./s)
    status = 200
    await w.findAll('[data-unsent] button').find((b) => b.text() === 'Try again')!.trigger('click')
    await flushPromises()
    expect(w.findAll('[data-unsent]')).toHaveLength(0)
    expect(calls[0]).toEqual(calls[1]) // the same nonce
    status = 500
    await write('no')
    await w.findAll('[data-unsent] button').find((b) => b.text() === 'Remove')!.trigger('click')
    expect(w.findAll('[data-unsent]')).toHaveLength(0)
  })

  it('lets you change and delete only your own', async () => {
    const { line } = await open()
    expect(line(1).findAll('button')).toHaveLength(0)
    expect(line(2).findAll('button').map((b) => b.attributes('title'))).toEqual(['Edit message', 'Delete message'])
    await line(2).get('button[title="Edit message"]').trigger('click')
    const box = line(2).get('[data-edit]')
    await box.setValue('better')
    await box.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(line(2).text()).toMatch(/better\s*\(edited\)/)
    await line(2).get('button[title="Delete message"]').trigger('click')
    expect(calls.map((c) => c[0])).toEqual(['PATCH', 'DELETE'])
  })

  it('lets a moderator delete, but not change, what others wrote', async () => {
    const { line } = await open({ moderator: true })
    expect(line(1).findAll('button').map((b) => b.attributes('title'))).toEqual(['Delete message'])
  })

  it('asks before deleting', async () => {
    vi.stubGlobal('confirm', () => false)
    const { line } = await open()
    await line(2).get('button[title="Delete message"]').trigger('click')
    expect(calls).toEqual([])
  })

  it('shows that one was deleted, and says when you may not write', async () => {
    rows[0] = message(1, 'ann', '', { isDeleted: true })
    const { w, line } = await open({ moderator: true, closed: 'Only moderators can write in this channel.' })
    expect(line(1).text()).toContain('Message deleted')
    expect(line(1).findAll('button')).toHaveLength(0)
    expect(w.find('textarea').exists()).toBe(false)
    expect(w.text()).toContain('Only moderators can write')
  })

  it('says what happened in a group, with nothing to change or delete', async () => {
    const person = (id: string) => ({ id, username: id, displayName: null, avatarKey: null })
    rows = [
      message(1, 'me', '', { event: 'added', target: person('<b>bob</b>') }), message(2, 'me', '', { event: 'removed', target: null }),
      message(3, 'ann', 'Film', { event: 'renamed' }), message(4, 'ann', '', { event: 'renamed' }), message(5, 'ann', '', { event: 'left' }), message(6, 'me', 'hi'),
    ]
    const { line } = await open({ moderator: true })
    expect(line(1).text()).toContain('me added <b>bob</b>')
    expect(line(2).text()).toContain('me removed someone')
    expect(line(3).text()).toContain('ann named the group Film')
    expect(line(4).text()).toContain("ann removed the group's name")
    expect(line(5).text()).toContain('ann left')
    for (const n of [1, 2, 3, 4, 5]) expect(line(n).findAll('button')).toHaveLength(0)
    expect(line(6).text()).toMatch(/me.*hi/s) // a heading of its own
  })

  it('says who called, and how long once it is over', async () => {
    const lasted = ['', '0', '59', '60', '754', '3600', '3723', '90061']
    rows = lasted.map((content, i) => message(i + 1, 'ann', content, { event: 'call' }))
    const { w, line } = await open({ moderator: true })
    expect(lasted.map((_, i) => line(i + 1).get('p').element.firstChild!.textContent!.trim())).toEqual([
      'ann started a call', 'ann started a call. It lasted 0 sec', 'ann started a call. It lasted 59 sec', 'ann started a call. It lasted 1 min 0 sec',
      'ann started a call. It lasted 12 min 34 sec', 'ann started a call. It lasted 1 h 0 min 0 sec', 'ann started a call. It lasted 1 h 2 min 3 sec',
      'ann started a call. It lasted 25 h 1 min 1 sec',
    ])
    expect(w.text()).not.toContain('changed the group')
    expect(line(1).find('time').exists()).toBe(true)
    expect(w.findAll('[data-message] button')).toHaveLength(0)
    useMessagesStore().notice(message(1, 'ann', '5', { event: 'call', rev: 9 })) // the running one ends
    await flushPromises()
    expect(line(1).text()).toContain('It lasted 5 sec')
  })

  it('uses the names of the server, and still names someone who left', async () => {
    const { line } = await open({ nameOf: (id: string) => (id === 'me' ? 'Boss' : undefined) })
    expect(line(2).text()).toContain('Boss')
    expect(line(1).text()).toContain('ann')
  })

  it('stops following when it is closed', async () => {
    const { w } = await open()
    w.unmount()
    useMessagesStore().notice(message(3, 'ann', 'later'))
    await flushPromises()
    expect(useMessagesStore().talk('c').rows.size).toBe(2)
  })
})
