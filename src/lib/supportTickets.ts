import prisma from './prisma';
import { emitSupportMessage, isAnyAdminInRoom, notifyAdmins } from '../socket';

/**
 * One conversation for the person, tickets for the team.
 *
 * In the app a customer or rider has a single support conversation. Behind it the team works in
 * tickets, and this file decides which ticket a message belongs to:
 *  - a ticket is still open: the message goes in the one that was active last;
 *  - the last ticket was resolved no more than REOPEN_DAYS ago: that ticket is opened again
 *    ("it is still not fixed"), so the team sees the whole story in one place;
 *  - otherwise: a new ticket.
 * Reports made from an order keep their own ticket and subject (routes/deliveries.ts).
 */
export const REOPEN_DAYS = 3;
export const GENERAL_SUBJECT = 'Support Request';

const isDone = (status: string) => status === 'RESOLVED' || status === 'CLOSED';

/** The ticket a new message from this person belongs in, or null when it starts a new one. */
export async function ticketFor(userId: string) {
  const open = await prisma.supportChat.findFirst({
    where: { userId, status: { in: ['OPEN', 'IN_PROGRESS'] } },
    orderBy: { updatedAt: 'desc' },
  });
  if (open) return open;
  const last = await prisma.supportChat.findFirst({ where: { userId }, orderBy: { updatedAt: 'desc' } });
  // Nothing changes a resolved ticket, so `updatedAt` is when it was resolved.
  const fresh = last?.status === 'RESOLVED' && Date.now() - last.updatedAt.getTime() <= REOPEN_DAYS * 24 * 60 * 60 * 1000;
  return fresh ? last : null;
}

/** One message at a time per person: two sent together would otherwise both find no ticket and start one each. */
const queue = new Map<string, Promise<unknown>>();
export function sendAsUser(userId: string, content: string) {
  const run = (queue.get(userId) ?? Promise.resolve()).catch(() => {}).then(async () => addUserMessage(userId, content, await ticketFor(userId)));
  queue.set(userId, run);
  const done = () => { if (queue.get(userId) === run) queue.delete(userId); };
  run.then(done, done);
  return run;
}

/** Add a person's message to a ticket (null = start one), opening a resolved ticket again, and tell the team. */
export async function addUserMessage(
  userId: string,
  content: string,
  ticket: { id: string; subject: string; status: string } | null,
  subject = GENERAL_SUBJECT,
) {
  const reopened = !!ticket && isDone(ticket.status);
  const chat = ticket
    ? await prisma.supportChat.update({ where: { id: ticket.id }, data: { updatedAt: new Date(), ...(reopened ? { status: 'OPEN' as const } : {}) } })
    : await prisma.supportChat.create({ data: { userId, subject } });
  const message = await prisma.supportMessage.create({ data: { chatId: chat.id, senderId: userId, content, isAgent: false } });

  emitSupportMessage(chat.id, message);
  // Staff who already have this ticket on screen see the message arrive.
  if (!isAnyAdminInRoom(`support:${chat.id}`)) {
    const preview = `${chat.subject}: ${content.slice(0, 80)}`;
    notifyAdmins({
      type: 'SYSTEM',
      title: !ticket ? 'New Support Ticket' : reopened ? 'Support ticket reopened' : 'New support message',
      body: !ticket ? 'A new support ticket has been created and needs attention.' : preview,
      data: { chatId: chat.id },
    }).catch(() => {});
  }
  return { chat, message, reopened };
}
