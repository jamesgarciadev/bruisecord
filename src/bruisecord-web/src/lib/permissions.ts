import type { MemberDto } from '@/lib/api'

// Mirrors GuildPerms on the server, which decides. This only hides what would be refused.
export const ROLES = ['Member', 'Moderator', 'Admin', 'Owner'] as const
export type Role = (typeof ROLES)[number]

const rank = (role: string): number => ROLES.indexOf(role as Role)

/** Is `me` at least `min`, someone else than `target`, and ranked above them? */
export function canActOn(me: MemberDto | null, target: MemberDto, min: Role): boolean {
  return (
    me !== null &&
    me.userId !== target.userId &&
    rank(me.role) >= rank(min) &&
    rank(me.role) > rank(target.role)
  )
}

export const isAtLeast = (me: MemberDto | null, min: Role): boolean =>
  me !== null && rank(me.role) >= rank(min)

/** The roles `me` may give to someone: lower than their own. */
export const grantableRoles = (me: MemberDto): Role[] => ROLES.filter((r) => rank(r) < rank(me.role))
