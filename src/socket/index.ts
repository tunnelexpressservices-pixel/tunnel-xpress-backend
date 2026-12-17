import { Server as SocketIOServer, Socket } from 'socket.io';
import { Server as HttpServer } from 'http';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import prisma from '../lib/prisma';
import { AuthPayload } from '../middleware/auth';
import { DISTANCE_FRESH_FOR, kmBetween, positionOf } from '../lib/riderPosition';
import { PAY_AS_YOU_GO, RECIPIENT, SENDER, isPayRider, payerOf } from '../lib/payMarks';
import { payBase, riderShareOf } from '../lib/commission';
import { isReviewUser, reviewIds } from '../lib/reviewAccounts';
import { blockedWith } from '../lib/blocks';

let io: SocketIOServer;

// ─── PRESENCE ────────────────────────────────────────────
// userId → live socket count. A user is "online" while any socket is open.
const onlineUsers = new Map<string, number>();
const onlineRoles = new Map<string, string>();

export function isUserOnline(userId: string): boolean {
  return (onlineUsers.get(userId) ?? 0) > 0;
}

export function isAnyAdminOnline(): boolean {
  for (const [id, count] of onlineUsers) {
    if (count > 0 && onlineRoles.get(id) === 'ADMIN') return true;
  }
  return false;
}

/** True when any of the user's sockets has joined the given room. */
export function isUserInRoom(userId: string, room: string): boolean {
  if (!io) return false;
  const ids = io.sockets.adapter.rooms.get(room);
  if (!ids) return false;
  for (const sid of ids) {
    const s = io.sockets.sockets.get(sid);
    if (s?.data?.user?.userId === userId) return true;
  }
  return false;
}

/** True when any connected admin has joined the given room. */
export function isAnyAdminInRoom(room: string): boolean {
  if (!io) return false;
  const ids = io.sockets.adapter.rooms.get(room);
  if (!ids) return false;
  for (const sid of ids) {
    const s = io.sockets.sockets.get(sid);
    if (s?.data?.user?.role === 'ADMIN') return true;
  }
  return false;
}

export function initializeSocketIO(httpServer: HttpServer) {
  io = new SocketIOServer(httpServer, {
    cors: {
      origin: config.cors.origin,
      methods: ['GET', 'POST'],
    },
  });

  // Authenticate socket connections
  io.use(async (socket, next) => {
    const token = socket.handshake.auth.token;
    if (!token) return next(new Error('Authentication required'));

    try {
      const decoded = jwt.verify(token, config.jwt.secret) as AuthPayload;
      const user = await prisma.user.findUnique({
        where: { id: decoded.userId },
        select: { id: true, role: true, isActive: true },
      });

      if (!user || !user.isActive) {
        return next(new Error('User not found'));
      }

      socket.data.user = { userId: user.id, role: user.role };
      next();
    } catch {
      next(new Error('Invalid token'));
    }
  });

  io.on('connection', (socket: Socket) => {
    const userId = socket.data.user.userId;
    const role = socket.data.user.role;

    // Join personal room for notifications
    socket.join(`user:${userId}`);
    // Riders also join a shared room so new orders can be broadcast to them
    if (role === 'RIDER') socket.join('riders');

    // Presence: mark online (first socket) and broadcast.
    const prev = onlineUsers.get(userId) ?? 0;
    onlineUsers.set(userId, prev + 1);
    onlineRoles.set(userId, role);
    if (prev === 0) io.emit('presence:update', { userId, online: true, role });

    console.log(`[Socket] ${role} ${userId} connected`);

    // Presence query: cb receives { online: string[], adminsOnline: boolean }.
    // Accepts user ids; the sentinel 'ADMINS' asks whether any admin is connected.
    socket.on('presence:query', (userIds: string[], cb?: (res: { online: string[]; adminsOnline: boolean }) => void) => {
      const ids = Array.isArray(userIds) ? userIds : [];
      cb?.({ online: ids.filter((id) => isUserOnline(id)), adminsOnline: isAnyAdminOnline() });
    });

    // ─── A DELIVERY'S LIVE UPDATES AND CHAT ───────────
    // Only its customer, its rider and staff may join: the chat messages arrive here.
    // `following`: what this phone still wants, so that leaving while the check runs is respected.
    const following = new Set<string>();
    socket.on('delivery:subscribe', async (deliveryId: string) => {
      const id = String(deliveryId);
      following.add(id);
      try {
        const d = await prisma.delivery.findUnique({ where: { id }, select: { customerId: true, rider: { select: { userId: true } } } });
        if (!d || (d.customerId !== userId && d.rider?.userId !== userId && role !== 'ADMIN')) return;
        if (following.has(id)) socket.join(`delivery:${id}`);
      } catch {}
    });

    socket.on('delivery:unsubscribe', (deliveryId: string) => {
      following.delete(String(deliveryId));
      socket.leave(`delivery:${deliveryId}`);
    });

    // Relay typing indicator to the other party in the delivery room.
    socket.on('delivery:typing', (deliveryId: string) => {
      if (!socket.rooms.has(`delivery:${deliveryId}`)) return;
      socket.to(`delivery:${deliveryId}`).emit('delivery:typing', { deliveryId, userId });
    });

    // ─── SUPPORT CHAT ROOMS ───────────────────────────
    // Only the chat owner or an admin may join a support room.
    socket.on('support:subscribe', async (chatId: string) => {
      try {
        const chat = await prisma.supportChat.findUnique({ where: { id: String(chatId) }, select: { userId: true } });
        if (!chat) return;
        if (chat.userId !== userId && role !== 'ADMIN') return;
        socket.join(`support:${chatId}`);
      } catch {}
    });

    socket.on('support:unsubscribe', (chatId: string) => {
      socket.leave(`support:${chatId}`);
    });

    socket.on('support:typing', (chatId: string) => {
      socket.to(`support:${chatId}`).emit('support:typing', { chatId, userId, isAgent: role === 'ADMIN' });
    });

    // Riders accept orders, move them along and go online through the API (routes/riders.ts), where
    // approval, ownership and the hand-off codes are checked. There are deliberately no socket
    // commands for any of that: the ones that used to be here skipped those checks, and no app
    // version ever sent them. The rider's position also comes in through the API (POST
    // /riders/location), never through a socket.

    // ─── DISCONNECT ──────────────────────────────────
    socket.on('disconnect', () => {
      const count = (onlineUsers.get(userId) ?? 1) - 1;
      if (count <= 0) {
        onlineUsers.delete(userId);
        io.emit('presence:update', { userId, online: false, role });
      } else {
        onlineUsers.set(userId, count);
      }
      console.log(`[Socket] ${role} ${userId} disconnected`);
    });
  });

  return io;
}

export function getIO(): SocketIOServer {
  if (!io) throw new Error('Socket.IO not initialized');
  return io;
}

// ─── HELPER: Emit delivery status to customer ───────────

export async function emitDeliveryStatus(deliveryId: string, status: string, extraData?: any) {
  if (!io) return;
  io.to(`delivery:${deliveryId}`).emit('delivery:statusUpdate', {
    deliveryId,
    status,
    ...extraData,
  });
}

// ─── HELPER: Emit a new chat message to a delivery room ─

export function emitDeliveryMessage(deliveryId: string, message: any) {
  if (!io) return;
  io.to(`delivery:${deliveryId}`).emit('delivery:message', message);
}

// ─── HELPER: Emit a new chat message to a support room ──

export function emitSupportMessage(chatId: string, message: any) {
  if (!io) return;
  io.to(`support:${chatId}`).emit('support:message', message);
}

// ─── HELPER: Tell the connected riders' apps that an order is waiting ──
// A reviewer's test order is told to the review rider only, and the other way round
// (lib/reviewAccounts.ts).

export async function announceOrder(customerId: string, order: Record<string, unknown>) {
  if (!io) return;
  const review = (await reviewIds().catch(() => [] as string[])).map((id) => `user:${id}`);
  if (await isReviewUser(customerId).catch(() => false)) io.to(review).emit('rider:newDelivery', order);
  else io.to('riders').except(review).emit('rider:newDelivery', order);
}

// ─── HELPER: End every live connection of one person ────

export function signOutEverywhere(userId: string) {
  if (!io) return;
  io.in(`user:${userId}`).disconnectSockets(true);
}

// ─── HELPER: Send notification to specific user ─────────

export async function emitNotification(userId: string, notification: {
  type: string;
  title: string;
  body: string;
  data?: any;
}) {
  // Persist so it shows up in the notifications list (and survives reconnect).
  let saved: any = null;
  try {
    saved = await prisma.notification.create({
      data: {
        userId,
        type: notification.type as any,
        title: notification.title,
        body: notification.body,
        data: notification.data ?? undefined,
      },
    });
  } catch {}
  if (!io) return;
  io.to(`user:${userId}`).emit('notification', saved ?? notification);
}

// ─── HELPER: notify every admin (persists + real-time) ──
export async function notifyAdmins(notification: { type: string; title: string; body: string; data?: any }) {
  try {
    const admins = await prisma.user.findMany({ where: { role: 'ADMIN', isActive: true }, select: { id: true } });
    for (const a of admins) await emitNotification(a.id, notification);
  } catch {}
}

// ─── RIDER MATCHING: notify available riders of a new job ───────
// Persists a notification per eligible rider (so it shows in the bell + list)
// AND emits it in real time. Riders whose position we do not know (or only know from a while ago)
// still get notified; the ones we can place are ranked closest-first.

export async function notifyRidersOfNewDelivery(deliveryId: string) {
  const delivery = await prisma.delivery.findUnique({ where: { id: deliveryId }, include: { payment: { select: { metadata: true } } } });
  if (!delivery || delivery.status !== 'FINDING_RIDER') return;

  const review = await isReviewUser(delivery.customerId);
  let riders = await prisma.riderProfile.findMany({
    where: {
      availability: 'ONLINE',
      isApproved: true,
      vehicleType: delivery.riderType,
      // Not someone who blocked this customer, or was blocked by them; and a reviewer's test order
      // rings the review rider only.
      userId: review ? { in: await reviewIds() } : { notIn: [...(await blockedWith(delivery.customerId)), ...(await reviewIds())] },
    },
    select: { id: true, userId: true, currentLat: true, currentLng: true, lastLocationAt: true },
    take: 50,
  });
  // An order the customer pays the rider for is only for riders who chose to be paid that way
  // (lib/riderWallet.ts); the others are not shown it, so they are not told of it either.
  const direct = isPayRider(delivery);
  if (direct && riders.length && !review) {
    const taking = await prisma.fundedWallet.findMany({
      where: { defaultTiming: PAY_AS_YOU_GO, userId: { in: riders.map((r) => r.userId) } },
      select: { userId: true },
    });
    const takes = new Set(taking.map((w) => w.userId));
    riders = riders.filter((r) => takes.has(r.userId));
  }

  const declined = new Set(delivery.declinedRiderIds ?? []);
  const ranked = riders
    .filter((r) => !declined.has(r.id))
    .map((r) => {
      const at = positionOf(r, DISTANCE_FRESH_FOR);
      return { r, dist: at ? kmBetween(at, delivery.pickupLat, delivery.pickupLng) : Number.POSITIVE_INFINITY };
    })
    .sort((a, b) => a.dist - b.dist)
    .slice(0, 10);

  const fee = Number(delivery.totalFee).toLocaleString();
  // The designed wording: where the pickup is and what the rider would earn. The title stays as it
  // is because riders' apps already in use pick this notice out by it (the newer app shows it as
  // "New delivery request").
  const earning = riderShareOf(payBase(delivery)).toLocaleString();
  const payer = payerOf(delivery);
  for (const { r } of ranked) {
    await emitNotification(r.userId, {
      type: 'ORDER',
      title: 'New delivery available',
      body: `Pickup at ${delivery.pickupAddress}. Estimated earning: ₦${earning}.${direct ? ` ${payer === RECIPIENT ? 'The recipient pays you' : payer === SENDER ? 'The sender pays you' : 'The customer pays you'} ₦${fee}${payer === RECIPIENT ? ' at drop-off' : ''}.` : ''}${delivery.weightKg ? ` Weight: up to ${delivery.weightKg.toLocaleString('en-NG')} kg.` : ''}${delivery.isFragile ? ' Fragile: handle with care.' : ''}`,
      data: {
        deliveryId: delivery.id,
        request: true,
        action: { label: 'View order', variant: 'purple', route: '/rider/orders' },
      },
    });
  }

  // The admin console also needs to know an order is waiting for a rider (a reviewer's test is not one).
  if (review) return;
  await notifyAdmins({
    type: 'ORDER',
    title: 'New Order Created',
    body: `${delivery.orderTag} · ₦${fee}${direct ? ' (paid to the rider)' : ''} · ${delivery.pickupAddress} → ${delivery.dropoffAddress} needs a rider.`,
    data: { deliveryId: delivery.id },
  });
}
