import type { ConversationDto, MessageDto, PersonDto } from '@/lib/api'

/** The server has the same limit. */
export const MAX_PEOPLE = 10

export const personName = (p: PersonDto): string => p.displayName || p.username

export const othersIn = (c: ConversationDto, me: string | undefined): PersonDto[] => c.people.filter((p) => p.id !== me)

/** A group without a name is called after the others in it. */
export const titleOf = (c: ConversationDto, me: string | undefined): string =>
  c.name || othersIn(c, me).map(personName).join(', ') || 'Only you'

/** A line that nobody typed, like "Ann added Bob"; null for a normal message. */
export function eventText(m: MessageDto, nameOf: (p: PersonDto) => string = personName): string | null {
  if (!m.event) return null
  const who = nameOf(m.author)
  const whom = m.target ? nameOf(m.target) : 'someone'
  if (m.event === 'added') return `${who} added ${whom}`
  if (m.event === 'removed') return `${who} removed ${whom}`
  if (m.event === 'left') return `${who} left`
  if (m.event === 'renamed') return m.content ? `${who} named the group ${m.content}` : `${who} removed the group's name`
  return `${who} changed the group`
}
