import { getRedis } from '../db/redis.js'
import { normalizeRoomCode } from '../utils/roomCode.js'

export interface RoomCallState {
  active: boolean
  startedBy: string | null
  participants: string[]
}

const MAX_CALL_PARTICIPANTS = 6
const JOIN_CALL = `
if not redis.call('GET', KEYS[1]) then return -1 end
if redis.call('SISMEMBER', KEYS[2], ARGV[1]) == 1 then return 1 end
if redis.call('SCARD', KEYS[2]) >= tonumber(ARGV[2]) then return 0 end
redis.call('SADD', KEYS[2], ARGV[1])
redis.call('PEXPIRE', KEYS[2], redis.call('PTTL', KEYS[1]))
return 1
`
const END_CALL = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('DEL', KEYS[1], KEYS[2])
return 1
`

function keys(code: string): [string, string] {
  const normalized = normalizeRoomCode(code)
  return [`room:call:${normalized}:host`, `room:call:${normalized}:members`]
}

export const roomCallStore = {
  async state(code: string): Promise<RoomCallState> {
    const [hostKey, membersKey] = keys(code)
    const [startedBy, participants] = await Promise.all([
      getRedis().get(hostKey),
      getRedis().smembers(membersKey),
    ])
    return { active: Boolean(startedBy), startedBy, participants: startedBy ? participants : [] }
  },

  async start(code: string, participantId: string, expiresAt: string): Promise<RoomCallState> {
    const remainingMs = new Date(expiresAt).getTime() - Date.now()
    if (remainingMs <= 0) return { active: false, startedBy: null, participants: [] }
    const [hostKey] = keys(code)
    await getRedis().set(hostKey, participantId, 'PX', remainingMs, 'NX')
    return this.state(code)
  },

  async join(code: string, participantId: string): Promise<'joined' | 'full' | 'ended'> {
    const result = await getRedis().eval(JOIN_CALL, 2, ...keys(code), participantId, MAX_CALL_PARTICIPANTS)
    return result === 1 ? 'joined' : result === 0 ? 'full' : 'ended'
  },

  async leave(code: string, participantId: string): Promise<void> {
    await getRedis().srem(keys(code)[1], participantId)
  },

  async isParticipant(code: string, participantId: string): Promise<boolean> {
    return (await getRedis().sismember(keys(code)[1], participantId)) === 1
  },

  async end(code: string, participantId: string): Promise<boolean> {
    return (await getRedis().eval(END_CALL, 2, ...keys(code), participantId)) === 1
  },

  async clear(code: string): Promise<void> {
    await getRedis().del(...keys(code))
  },
}
