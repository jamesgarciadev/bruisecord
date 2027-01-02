// Calls in private conversations and groups, for every page that can start one (docs/messages-design.md, section 3).
import type { ConversationDto, PersonDto } from '@/lib/api'
import { othersIn } from '@/lib/conversations'
import { useAuthStore } from '@/stores/auth'
import { useConversationsStore } from '@/stores/conversations'
import { useGuildsStore } from '@/stores/guilds'
import { useVoiceStore } from '@/stores/voice'

/** The others in the call of this conversation, as the server reports them. */
export function othersInCall(c: ConversationDto): PersonDto[] {
  const states = useGuildsStore().voiceStates
  return othersIn(c, useAuthStore().user?.id).filter((p) => states[p.id]?.channelId === c.id)
}

/**
 * Joins the call of this conversation, or starts one if nobody is in it. Joining can't start a new call if that one just ended.
 * `joinOnly`: never start one, because the button said "Join". Leaves another call; does nothing if you are already in this one.
 */
export function callOrJoin(conversationId: string, joinOnly = false): void {
  const talk = useConversationsStore().find(conversationId)
  void useVoiceStore().join(conversationId, joinOnly || (talk !== null && othersInCall(talk).length > 0))
}
