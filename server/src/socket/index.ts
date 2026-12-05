import type { Server as HttpServer } from 'node:http'
import type { Redis } from 'ioredis'
import { createAdapter } from '@socket.io/redis-adapter'
import { Server } from 'socket.io'
import { z } from 'zod'
import { config } from '../config.js'
import {
  RATE_LIMITS,
  checkRateLimit,
  clientIpFromSocket,
} from '../services/rateLimit.js'
import { roomStore } from '../store/roomStore.js'
import { roomCallStore } from '../store/roomCallStore.js'
import { waitingParticipants } from '../store/meetingStore.js'
import type { ActivityItem, MeetingRecord } from '../types.js'
import { toPublicRoom } from '../utils/publicRoom.js'
import { isValidRoomCode, normalizeRoomCode } from '../utils/roomCode.js'
import { registerMeetingSocketHandlers } from './meetings.js'
import { trackSocketCleanup } from './cleanupTasks.js'

const joinSchema = z.object({
  code: z.string(),
  participantId: z.string().uuid(),
  accessToken: z.string().min(20),
})

const activitySchema = z.object({
  id: z.string().uuid().optional(),
  type: z.enum(['message', 'link', 'clipboard', 'code', 'meeting']),
  content: z.string().min(1).max(10000),
  fileMeta: z
    .object({
      fileName: z.string(),
      fileSize: z.number(),
      mimeType: z.string(),
      transferId: z.string().uuid().optional(),
      progress: z.number().min(0).max(1).optional(),
      status: z.enum(['pending', 'transferring', 'complete', 'failed']).optional(),
      transferPath: z.enum(['direct', 'relay', 'storage']).optional(),
      downloadUrl: z.string().url().optional(),
    })
    .optional(),
})

const fileSignalSchema = z.object({
  targetParticipantId: z.string().uuid(),
  senderParticipantId: z.string().uuid(),
  payload: z.unknown(),
})
const callSignalSchema = z.object({
  targetParticipantId: z.string().uuid(),
  senderParticipantId: z.string().uuid(),
  payload: z.unknown(),
})
const callMediaSchema = z.object({
  isMuted: z.boolean().optional(),
  isCameraOff: z.boolean().optional(),
  isScreenSharing: z.boolean().optional(),
}).strict()

interface RoomSocketSession {
  code: string
  participantId: string
  senderName: string
}

let roomIo: Server | null = null
export function broadcastRoomActivity(code: string, item: ActivityItem): void {
  roomIo?.to(code).emit('activity', item)
}
export function broadcastRoomState(code: string, room: ReturnType<typeof toPublicRoom>): void {
  roomIo?.to(code).emit('room-state', room)
}
export function broadcastMeetingWaiting(meeting: MeetingRecord): void {
  for (const person of meeting.participants) {
    if (person.admitted && (person.isHost || person.isCoHost) && person.socketId) {
      roomIo?.to(person.socketId).emit('meeting-waiting', waitingParticipants(meeting))
    }
  }
}

export function createSocketServer(
  httpServer: HttpServer,
  redisClients?: { redisPub: Redis; redisSub: Redis },
) {
  const io = new Server(httpServer, {
    cors: {
      origin: config.clientOrigin,
      methods: ['GET', 'POST'],
    },
  })
  roomIo = io

  if (redisClients) {
    io.adapter(createAdapter(redisClients.redisPub, redisClients.redisSub))
  }

  roomStore.setOnExpire(async (code) => {
    await roomCallStore.clear(code)
    io.to(code).emit('room-expired')
    io.to(code).emit('room-call-state', { active: false, startedBy: null, participants: [] })
    await io.in(code).socketsLeave(code)
  })

  roomStore.startExpiryPoller()

  io.on('connection', (socket) => {
    let roomSession: RoomSocketSession | null = null
    registerMeetingSocketHandlers(io, socket)

    socket.on('join-room', async (payload, ack) => {
      const ip = clientIpFromSocket(socket.handshake)
      const joinLimit = await checkRateLimit(
        `join-room:${ip}`,
        RATE_LIMITS.joinIp.max,
        RATE_LIMITS.joinIp.windowMs,
      )
      if (!joinLimit.allowed) {
        ack?.({ ok: false, error: 'Slow down a bit', code: 'rate_limited' })
        return
      }

      const parsed = joinSchema.safeParse(payload)
      if (!parsed.success) {
        ack?.({ ok: false, error: 'Invalid join payload' })
        return
      }

      const code = normalizeRoomCode(parsed.data.code)
      if (!isValidRoomCode(code)) {
        ack?.({ ok: false, error: 'Invalid room code' })
        return
      }
      if (roomSession && (roomSession.code !== code || roomSession.participantId !== parsed.data.participantId)) {
        ack?.({ ok: false, error: 'Leave the current room before joining another' })
        return
      }

      const authorized = await roomStore.authorize(code, parsed.data.accessToken)
      if (!authorized || authorized.participantId !== parsed.data.participantId || authorized.room.status !== 'active') {
        ack?.({ ok: false, error: 'Room access denied' })
        return
      }
      const room = await roomStore.bindSocket(code, parsed.data.participantId, socket.id)
      if (!room) {
        ack?.({ ok: false, error: 'Room not found or participant invalid' })
        return
      }

      roomSession = { code, participantId: parsed.data.participantId,
        senderName: room.participants.find((person) => person.id === parsed.data.participantId)?.name ?? 'Guest' }
      await socket.join(code)

      const call = await roomCallStore.state(code)
      ack?.({ ok: true, room: toPublicRoom(room), call })
      socket.emit('room-call-state', call)
      socket.to(code).emit('room-state', toPublicRoom(room))
    })

    const publishCallState = async (code: string) => {
      const state = await roomCallStore.state(code)
      io.to(code).emit('room-call-state', state)
      return state
    }

    socket.on('room-call-get', async (_payload, ack) => {
      if (!roomSession) { ack?.({ ok: false, error: 'Not in a room' }); return }
      ack?.({ ok: true, call: await roomCallStore.state(roomSession.code) })
    })

    socket.on('room-call-start', async (_payload, ack) => {
      if (!roomSession) { ack?.({ ok: false, error: 'Not in a room' }); return }
      const room = await roomStore.getRoom(roomSession.code, false)
      if (!room) { ack?.({ ok: false, error: 'Room expired or unavailable' }); return }
      const state = await roomCallStore.start(roomSession.code, roomSession.participantId, room.expiresAt)
      if (!state.active) { ack?.({ ok: false, error: 'Room expired or unavailable' }); return }
      ack?.({ ok: true, call: state })
      io.to(roomSession.code).emit('room-call-state', state)
    })

    socket.on('room-call-join', async (_payload, ack) => {
      if (!roomSession) { ack?.({ ok: false, error: 'Not in a room' }); return }
      if (!(await roomStore.getRoom(roomSession.code, false))) {
        ack?.({ ok: false, error: 'Room expired or unavailable' }); return
      }
      const result = await roomCallStore.join(roomSession.code, roomSession.participantId)
      if (result !== 'joined') {
        ack?.({ ok: false, error: result === 'full' ? 'This call supports at most 6 participants.' : 'Call has ended' })
        return
      }
      const state = await publishCallState(roomSession.code)
      ack?.({ ok: true, call: state })
    })

    socket.on('room-call-leave', async (_payload, ack) => {
      if (!roomSession) { ack?.({ ok: false, error: 'Not in a room' }); return }
      await roomCallStore.leave(roomSession.code, roomSession.participantId)
      const state = await publishCallState(roomSession.code)
      ack?.({ ok: true, call: state })
    })

    socket.on('room-call-end', async (_payload, ack) => {
      if (!roomSession) { ack?.({ ok: false, error: 'Not in a room' }); return }
      const call = await roomCallStore.state(roomSession.code)
      const room = await roomStore.getRoom(roomSession.code, false)
      const starterOnline = room?.participants.some((person) => person.id === call.startedBy && person.socketId)
      if (!call.active || (call.startedBy !== roomSession.participantId && starterOnline)) {
        ack?.({ ok: false, error: 'Only the call starter can end it while they are online' }); return
      }
      const ended = await roomCallStore.end(roomSession.code, call.startedBy!)
      if (!ended) { ack?.({ ok: false, error: 'Call has already ended' }); return }
      const state = await publishCallState(roomSession.code)
      ack?.({ ok: true, call: state })
    })

    socket.on('room-call-media', async (payload) => {
      if (!roomSession || !(await roomCallStore.isParticipant(roomSession.code, roomSession.participantId))) return
      const parsed = callMediaSchema.safeParse(payload)
      if (!parsed.success) return
      socket.to(roomSession.code).emit('room-call-media', {
        participantId: roomSession.participantId, ...parsed.data,
      })
    })

    const relayCallSignal = async (
      event: 'room-call-offer' | 'room-call-answer' | 'room-call-ice-candidate',
      payload: unknown,
    ) => {
      if (!roomSession) return
      const parsed = callSignalSchema.safeParse(payload)
      if (!parsed.success || parsed.data.senderParticipantId !== roomSession.participantId) return
      const { code, participantId } = roomSession
      if (!(await roomCallStore.isParticipant(code, participantId))
        || !(await roomCallStore.isParticipant(code, parsed.data.targetParticipantId))) return
      const room = await roomStore.getRoom(code, false)
      const target = room?.participants.find((person) => person.id === parsed.data.targetParticipantId)
      if (target?.socketId) io.to(target.socketId).emit(event, parsed.data)
    }
    socket.on('room-call-offer', (payload) => { void relayCallSignal('room-call-offer', payload) })
    socket.on('room-call-answer', (payload) => { void relayCallSignal('room-call-answer', payload) })
    socket.on('room-call-ice-candidate', (payload) => { void relayCallSignal('room-call-ice-candidate', payload) })

    socket.on('activity', async (payload, ack) => {
      if (!roomSession) {
        ack?.({ ok: false, error: 'Not in a room' })
        return
      }

      const activityLimit = await checkRateLimit(
        `activity:${socket.id}`,
        RATE_LIMITS.activity.max,
        RATE_LIMITS.activity.windowMs,
      )
      if (!activityLimit.allowed) {
        ack?.({ ok: false, error: 'Slow down a bit', code: 'rate_limited' })
        return
      }

      const parsed = activitySchema.safeParse(payload)
      if (!parsed.success) {
        ack?.({ ok: false, error: 'Invalid activity' })
        return
      }

      const activity = await roomStore.addActivity(roomSession.code, {
        id: parsed.data.id,
        type: parsed.data.type,
        content: parsed.data.content,
        sender: roomSession.senderName,
        senderId: roomSession.participantId,
      })

      if (!activity) {
        ack?.({ ok: false, error: 'Room expired or unavailable' })
        return
      }
      io.to(roomSession.code).emit('activity', activity)
      ack?.({ ok: true, activity })
    })

    socket.on('system-activity', async (content: string) => {
      if (!roomSession || typeof content !== 'string' || !content.trim()) return

      const room = await roomStore.getRoom(roomSession.code, false)
      if (!room) return

      const participant = room.participants.find((p) => p.id === roomSession!.participantId)
      const activity = await roomStore.addActivity(roomSession.code, {
        type: 'meeting',
        content: content.trim(),
        sender: participant?.name ?? 'Guest',
        senderId: roomSession.participantId,
      })

      if (activity) {
        io.to(roomSession.code).emit('activity', activity as ActivityItem)
      }
    })

    const relayFileSignal = async (
      event: 'file-offer' | 'file-answer' | 'file-ice-candidate',
      payload: unknown,
    ) => {
      if (!roomSession) return
      const parsed = fileSignalSchema.safeParse(payload)
      if (!parsed.success) return
      if (parsed.data.senderParticipantId !== roomSession.participantId) return
      if (!(await roomStore.getRoom(roomSession.code, false))) return

      socket.to(roomSession.code).emit(event, parsed.data)
    }

    socket.on('file-offer', (payload) => {
      void relayFileSignal('file-offer', payload)
    })
    socket.on('file-answer', (payload) => {
      void relayFileSignal('file-answer', payload)
    })
    socket.on('file-ice-candidate', (payload) => {
      void relayFileSignal('file-ice-candidate', payload)
    })

    socket.on('file-transfer-complete', async (payload) => {
      if (!roomSession) return
      const schema = z.object({
        activityId: z.string(),
        transferId: z.string().uuid(),
        downloadUrl: z.string().url(),
        transferPath: z.enum(['direct', 'relay', 'storage']),
      })
      const parsed = schema.safeParse(payload)
      if (!parsed.success) return
      if (!(await roomStore.getRoom(roomSession.code, false))) return

      io.to(roomSession.code).emit('file-transfer-complete', {
        ...parsed.data,
        senderParticipantId: roomSession.participantId,
      })
    })

    socket.on('leave-room', async () => {
      if (!roomSession) return

      const { code, participantId } = roomSession
      const call = await roomCallStore.state(code)
      if (call.startedBy === participantId) await roomCallStore.end(code, participantId)
      else await roomCallStore.leave(code, participantId)
      await publishCallState(code)
      await roomStore.unbindSocket(code, participantId, socket.id)
      await socket.leave(code)
      const room = await roomStore.getRoom(code)
      if (room) {
        io.to(code).emit('room-state', toPublicRoom(room))
      }
      roomSession = null
    })

    socket.on('disconnect', () => {
      trackSocketCleanup((async () => {
        if (!roomSession) return

        const { code, participantId } = roomSession
        await roomCallStore.leave(code, participantId)
        await publishCallState(code)
        const room = await roomStore.unbindSocket(code, participantId, socket.id)
        if (room) {
          io.to(code).emit('room-state', toPublicRoom(room))
        } else {
          const current = await roomStore.getRoom(code)
          if (current) io.to(code).emit('room-state', toPublicRoom(current))
          else io.to(code).emit('room-expired')
        }
        roomSession = null
      })())
    })
  })

  return io
}
