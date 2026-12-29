import { Router, Request, Response } from 'express';
import prisma from '../lib/prisma';
import { AppError } from '../lib/errors';
import { asyncHandler } from '../lib/asyncHandler';
import { authenticate } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { createChatSchema, sendMessageSchema } from '../schemas';
import { getSettings } from '../lib/settings';
import { addUserMessage, GENERAL_SUBJECT, sendAsUser } from '../lib/supportTickets';

const router = Router();

router.use(authenticate);

// ─── FAQS + SUPPORT CONFIG ──────────────────────────────
const FAQS = [
  { id: 'contact', question: 'How do I contact customer support?', answer: 'Tap "Live Chat" to message an agent in real time, or "Call Now" to reach our support line. You can also start a chat from the Support screen at any time.' },
  { id: 'become-rider', question: 'How do I become a rider on Tunnel Express?', answer: 'Sign up, choose "Rider", then complete identity verification: personal details, a valid government ID, a selfie, your rider permit, and your vehicle details. Once approved you can go online and start accepting deliveries.' },
  { id: 'requests', question: 'How do I get delivery requests?', answer: 'Toggle "Go Online" on your home screen. While online and verified, nearby paid orders appear in your requests. Accept one to start the trip; declining a request hides it from you.' },
  { id: 'earn-paid', question: 'How do I earn and get paid?', answer: 'You earn a commission on every completed delivery. Earnings collect under Earnings & Payouts. Add a verified bank account, then tap "Request payout" to move your pending earnings to your bank.' },
  { id: 'documents', question: 'What documents are required for verification?', answer: 'A valid government-issued ID (NIN, Voter\'s card, Driver\'s license, or International Passport), a clear selfie, your rider permit/licence, and your vehicle plate details.' },
  { id: 'issue', question: 'What if there\'s an issue during a delivery?', answer: 'Use the in-app call or chat to reach the customer. If you can\'t resolve it, contact support via Live Chat or the hotline and we\'ll help right away.' },
  { id: 'code', question: 'Why do I need a code to complete a delivery?', answer: 'At drop-off the customer gives you a unique code shown in their app. Entering it confirms the package reached the right person and releases your earning for the trip.' },
];

router.get(
  '/faqs',
  asyncHandler(async (_req: Request, res: Response) => {
    res.json({ success: true, data: FAQS });
  })
);

router.get(
  '/config',
  asyncHandler(async (_req: Request, res: Response) => {
    // The phone line and its hours are set in the admin console (lib/settings.ts). With no number
    // the app offers chat in place of a call; the hours are said only if they are set.
    const { support } = await getSettings();
    res.json({
      success: true,
      data: {
        phone: support.phone,
        email: process.env.SUPPORT_EMAIL || 'support@tunnel-xpress.com',
        hours: support.hours,
      },
    });
  })
);

// ─── LIST MY SUPPORT CHATS ─────────────────────────────

router.get(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const chats = await prisma.supportChat.findMany({
      where: { userId: req.user!.userId },
      include: {
        messages: {
          take: 1,
          orderBy: { createdAt: 'desc' },
          select: { content: true, createdAt: true, isAgent: true },
        },
      },
      orderBy: { updatedAt: 'desc' },
    });

    res.json({ success: true, data: chats });
  })
);

// ─── MY CONVERSATION ────────────────────────────────────
// Everything this person and support have written, as one conversation, with the tickets it is
// made of. The app shows only this (lib/supportTickets.ts says which ticket a message goes to).

router.get(
  '/thread',
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user!.userId;
    const [tickets, latest] = await Promise.all([
      prisma.supportChat.findMany({
        where: { userId },
        orderBy: { updatedAt: 'desc' },
        select: { id: true, subject: true, status: true, createdAt: true, updatedAt: true },
      }),
      prisma.supportMessage.findMany({ where: { chat: { userId } }, orderBy: { createdAt: 'desc' }, take: 300 }),
    ]);
    res.json({ success: true, data: { tickets, messages: latest.reverse() } });
  })
);

router.post(
  '/messages',
  validate(sendMessageSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user!.userId;
    const { chat, message } = await sendAsUser(userId, req.body.content);
    res.status(201).json({ success: true, data: { message, ticket: { id: chat.id, subject: chat.subject, status: chat.status, createdAt: chat.createdAt, updatedAt: chat.updatedAt } } });
  })
);

// ─── CREATE SUPPORT CHAT ────────────────────────────────
// Apps up to 1.2.1 call this each time "Live Chat" is opened and written in. A general message
// continues the person's current ticket, so they get their conversation back too.

router.post(
  '/',
  validate(createChatSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user!.userId;
    const { subject, message } = req.body;
    const { chat } = subject === GENERAL_SUBJECT ? await sendAsUser(userId, message) : await addUserMessage(userId, message, null, subject);
    const messages = await prisma.supportMessage.findMany({ where: { chatId: chat.id }, orderBy: { createdAt: 'asc' } });
    res.status(201).json({ success: true, data: { ...chat, messages } });
  })
);

// ─── GET CHAT MESSAGES ──────────────────────────────────

router.get(
  '/:chatId/messages',
  asyncHandler(async (req: Request, res: Response) => {
    const chat = await prisma.supportChat.findFirst({
      where: { id: req.params.chatId as string, userId: req.user!.userId },
    });

    if (!chat) throw new AppError('Chat not found', 404);

    const messages = await prisma.supportMessage.findMany({
      where: { chatId: req.params.chatId as string },
      orderBy: { createdAt: 'asc' },
    });

    res.json({ success: true, data: { chat, messages } });
  })
);

// ─── SEND MESSAGE ───────────────────────────────────────

router.post(
  '/:chatId/messages',
  validate(sendMessageSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const chat = await prisma.supportChat.findFirst({
      where: { id: req.params.chatId as string, userId: req.user!.userId },
    });

    if (!chat) throw new AppError('Chat not found', 404);
    if (chat.status === 'CLOSED') {
      throw new AppError('This chat has been closed', 400);
    }

    const { message } = await addUserMessage(req.user!.userId, req.body.content, chat);

    res.status(201).json({ success: true, data: message });
  })
);

export default router;
