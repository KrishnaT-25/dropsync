import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { roomCallStore } from '../store/roomCallStore.js'
import { roomStore } from '../store/roomStore.js'
import { DurableRoom } from '../models/DurableRoom.js'
import {
  connectClient, flushRateLimitKeys, startTestServer, stopTestServer, waitConnected,
  type TestHarness,
} from './helpers.js'

function emitAck<T>(socket: ReturnType<typeof connectClient>, event: string, payload: unknown = {}) {
  return new Promise<T>((resolve) => socket.emit(event, payload, (ack: T) => resolve(ack)))
}

describe('room-scoped video calls', () => {
  let h: TestHarness
  beforeAll(async () => { h = await startTestServer() })
  afterAll(async () => { await stopTestServer() })
  beforeEach(async () => { await flushRateLimitKeys() })

  it('keeps the sharing room and activity when the call ends', async () => {
    const created = await h.agent.post('/api/rooms').send({ name: 'Call test', durationMinutes: 5 })
    const code = created.body.room.code as string
    const guest = await h.agent.post(`/api/rooms/${code}/join`).send({ displayName: 'Guest' })
    const hostSocket = connectClient(h.baseUrl)
    const guestSocket = connectClient(h.baseUrl)
    await Promise.all([waitConnected(hostSocket), waitConnected(guestSocket)])
    try {
      expect((await emitAck<{ ok: boolean }>(hostSocket, 'join-room', {
        code, participantId: created.body.participantId, accessToken: created.body.accessToken,
      })).ok).toBe(true)
      expect((await emitAck<{ ok: boolean }>(guestSocket, 'join-room', {
        code, participantId: guest.body.participantId, accessToken: guest.body.accessToken,
      })).ok).toBe(true)

      const started = await emitAck<{ ok: boolean; call: { startedBy: string } }>(hostSocket, 'room-call-start')
      expect(started.ok).toBe(true)
      expect(started.call.startedBy).toBe(created.body.participantId)
      expect((await emitAck<{ ok: boolean }>(hostSocket, 'room-call-join')).ok).toBe(true)
      expect((await emitAck<{ ok: boolean }>(guestSocket, 'room-call-join')).ok).toBe(true)
      expect((await roomCallStore.state(code)).participants).toHaveLength(2)

      const activity = await emitAck<{ ok: boolean }>(guestSocket, 'activity', {
        id: randomUUID(), type: 'message', content: 'shared during call',
      })
      expect(activity.ok).toBe(true)
      expect((await emitAck<{ ok: boolean }>(guestSocket, 'room-call-end')).ok).toBe(false)
      expect((await emitAck<{ ok: boolean }>(hostSocket, 'room-call-end')).ok).toBe(true)
      expect((await roomCallStore.state(code)).active).toBe(false)

      const room = await h.agent.get(`/api/rooms/${code}`)
        .set('Authorization', `Bearer ${created.body.accessToken}`)
      expect(room.status).toBe(200)
      expect(room.body.room.status).toBe('active')
      expect(room.body.room.activities.some((item: { content: string }) => item.content === 'shared during call')).toBe(true)
    } finally {
      hostSocket.disconnect()
      guestSocket.disconnect()
    }
  })

  it('rejects call actions from sockets outside the room', async () => {
    const created = await h.agent.post('/api/rooms').send({})
    const outsider = connectClient(h.baseUrl)
    await waitConnected(outsider)
    try {
      expect((await emitAck<{ ok: boolean }>(outsider, 'room-call-start')).ok).toBe(false)
      expect((await emitAck<{ ok: boolean }>(outsider, 'room-call-join')).ok).toBe(false)
      expect((await emitAck<{ ok: boolean }>(outsider, 'room-call-end')).ok).toBe(false)
      expect((await roomCallStore.state(created.body.room.code)).active).toBe(false)
    } finally { outsider.disconnect() }
  })

  it('allows one call per room and caps media participation at six', async () => {
    const created = await h.agent.post('/api/rooms').send({})
    const code = created.body.room.code as string
    const first = await roomCallStore.start(code, created.body.participantId, created.body.room.expiresAt)
    const second = await roomCallStore.start(code, randomUUID(), created.body.room.expiresAt)
    expect(second.startedBy).toBe(first.startedBy)
    for (let index = 0; index < 6; index++) {
      expect(await roomCallStore.join(code, randomUUID())).toBe('joined')
    }
    expect(await roomCallStore.join(code, randomUUID())).toBe('full')
    await roomCallStore.clear(code)
  })

  it('ends the call when the room is deleted', async () => {
    const created = await h.agent.post('/api/rooms').send({})
    const code = created.body.room.code as string
    await roomCallStore.start(code, created.body.participantId, created.body.room.expiresAt)
    expect((await roomCallStore.state(code)).active).toBe(true)
    const deleted = await h.agent.delete(`/api/rooms/${code}`).send({ recoveryKey: created.body.recoveryKey })
    expect(deleted.status).toBe(202)
    expect((await roomCallStore.state(code)).active).toBe(false)
  })

  it('ends the call at room expiry while preserving read-only recovery', async () => {
    const created = await h.agent.post('/api/rooms').send({ durationMinutes: 5 })
    const code = created.body.room.code as string
    await roomCallStore.start(code, created.body.participantId, created.body.room.expiresAt)
    await DurableRoom.updateOne({ code }, { $set: { expiresAt: new Date(Date.now() - 1000) } })
    await roomStore.expireRoom(code)
    expect((await roomCallStore.state(code)).active).toBe(false)
    const recovered = await h.agent.get(`/api/rooms/${code}`)
      .set('Authorization', `Bearer ${created.body.accessToken}`)
    expect(recovered.status).toBe(200)
    expect(recovered.body.room.status).toBe('expired_recoverable')
  })

  it('routes signaling only to a participant in the same active call', async () => {
    const firstRoom = await h.agent.post('/api/rooms').send({})
    const secondRoom = await h.agent.post('/api/rooms').send({})
    const guest = await h.agent.post(`/api/rooms/${firstRoom.body.room.code}/join`).send({ displayName: 'Guest' })
    const hostSocket = connectClient(h.baseUrl)
    const guestSocket = connectClient(h.baseUrl)
    const otherSocket = connectClient(h.baseUrl)
    await Promise.all([waitConnected(hostSocket), waitConnected(guestSocket), waitConnected(otherSocket)])
    try {
      await emitAck(hostSocket, 'join-room', { code: firstRoom.body.room.code, participantId: firstRoom.body.participantId, accessToken: firstRoom.body.accessToken })
      await emitAck(guestSocket, 'join-room', { code: firstRoom.body.room.code, participantId: guest.body.participantId, accessToken: guest.body.accessToken })
      await emitAck(otherSocket, 'join-room', { code: secondRoom.body.room.code, participantId: secondRoom.body.participantId, accessToken: secondRoom.body.accessToken })
      await emitAck(hostSocket, 'room-call-start')
      await emitAck(hostSocket, 'room-call-join')
      await emitAck(guestSocket, 'room-call-join')

      const received = new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('call signal not received')), 2000)
        guestSocket.once('room-call-offer', (signal) => { clearTimeout(timer); resolve(signal) })
      })
      let crossRoomSignals = 0
      otherSocket.on('room-call-offer', () => { crossRoomSignals++ })
      hostSocket.emit('room-call-offer', {
        senderParticipantId: firstRoom.body.participantId,
        targetParticipantId: guest.body.participantId,
        payload: { sdp: 'test' },
      })
      expect(await received).toMatchObject({ senderParticipantId: firstRoom.body.participantId })
      hostSocket.emit('room-call-offer', {
        senderParticipantId: firstRoom.body.participantId,
        targetParticipantId: secondRoom.body.participantId,
        payload: { sdp: 'blocked' },
      })
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(crossRoomSignals).toBe(0)
    } finally {
      hostSocket.disconnect()
      guestSocket.disconnect()
      otherSocket.disconnect()
    }
  })
})
