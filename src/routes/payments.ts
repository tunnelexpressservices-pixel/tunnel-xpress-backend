import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import prisma from '../lib/prisma';
import { AppError } from '../lib/errors';
import { asyncHandler } from '../lib/asyncHandler';
import { authenticate } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { initPaymentSchema, verifyPaymentSchema } from '../schemas';
import { config } from '../config';
import { applyTransferStatus } from '../lib/withdrawals';
import { FAKE_PAYMENTS, chargeAuthorization, chargeBankTransfer, initializePaystackTransaction, verifyPaystackTransaction } from '../lib/paystackCharges';
import { isAwaitingPayment, isUnpaid, settlePaid } from '../lib/orderPayment';
import { refundDeliveryPayment } from '../lib/refunds';
import { creditTopUp, isTopUpRef, payDeliveryFromWallet, requireWallet } from '../lib/customerWallet';

const router = Router();

router.use(authenticate);

// What happens to the ORDER once its money is in (offered to riders, or the waiting rider told to
// set off) is decided in one place: settlePaid() in lib/orderPayment.ts.

// ─── INITIALIZE PAYMENT ─────────────────────────────────

router.post(
  '/initialize',
  validate(initPaymentSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { deliveryId, method, savedCardId } = req.body;

    const delivery = await prisma.delivery.findUnique({
      where: { id: deliveryId },
      include: { payment: { select: { status: true, metadata: true } } },
    });

    if (!delivery) throw new AppError('Delivery not found', 404);
    if (delivery.customerId !== req.user!.userId) {
      throw new AppError('Not authorized', 403);
    }
    // Payable: an order that is paid before a rider is looked for, or one a rider has accepted and
    // is waiting on (lib/orderPayment.ts).
    if (delivery.status !== 'PENDING_PAYMENT' && !isAwaitingPayment(delivery)) {
      if (delivery.status === 'FINDING_RIDER' && isUnpaid(delivery)) {
        throw new AppError('No rider has accepted this order yet. You only pay once one has.', 400);
      }
      throw new AppError('Delivery is not awaiting payment', 400);
    }

    // Check for existing pending payment
    const existingPayment = await prisma.payment.findUnique({
      where: { deliveryId },
    });
    if (existingPayment && existingPayment.status === 'SUCCESS') {
      throw new AppError('Payment already completed', 400);
    }

    const user = await prisma.user.findUnique({
      where: { id: req.user!.userId },
      select: { email: true },
    });

    const reference = `TXN_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

    // ─── WALLET / COUPON ────────────────────────────────
    // Paid from the user's earned balance — no Paystack involved. The
    // conditional decrement makes a double-tap or race unable to overdraw.
    if (method === 'WALLET') {
      const paid = await prisma.$transaction(async (tx) => {
        const debit = await tx.wallet.updateMany({
          where: { userId: req.user!.userId, balance: { gte: delivery.totalFee } },
          data: { balance: { decrement: delivery.totalFee } },
        });
        if (debit.count === 0) return null;
        return tx.payment.upsert({
          where: { deliveryId },
          update: { amount: delivery.totalFee, method, status: 'SUCCESS', paystackRef: reference },
          create: { deliveryId, userId: req.user!.userId, amount: delivery.totalFee, method, status: 'SUCCESS', paystackRef: reference },
        });
      });
      if (!paid) throw new AppError('Your coupon balance is not enough for this delivery. Please choose another payment method.', 400);
      if ((await settlePaid(deliveryId)) === 'stray') {
        // The order stopped waiting for money in the same moment (cancelled, say): give it straight back.
        await refundDeliveryPayment(deliveryId);
        throw new AppError('This order is no longer waiting for payment. Nothing was taken from your coupon balance.', 409);
      }
      return res.json({ success: true, data: { payment: paid, requiresAction: false, reference } });
    }

    // ─── WALLET BALANCE ─────────────────────────────────
    // Paid from money the customer has put in their wallet (lib/customerWallet.ts). No Paystack.
    if (method === 'WALLET_BALANCE') {
      requireWallet();
      const paid = await payDeliveryFromWallet(delivery, reference);
      if (!paid) throw new AppError('Your wallet balance is not enough for this delivery. Add money to your wallet, or choose another payment method.', 400);
      if ((await settlePaid(deliveryId)) === 'stray') {
        await refundDeliveryPayment(deliveryId);
        throw new AppError('This order is no longer waiting for payment. The money is back in your wallet.', 409);
      }
      return res.json({ success: true, data: { payment: paid, requiresAction: false, reference } });
    }

    // ─── FAKE MODE ──────────────────────────────────────
    // No Paystack key configured: pretend the charge succeeded immediately.
    if (FAKE_PAYMENTS) {
      const payment = await prisma.payment.upsert({
        where: { deliveryId },
        update: {
          amount: delivery.totalFee,
          method,
          status: 'SUCCESS',
          paystackRef: reference,
        },
        create: {
          deliveryId,
          userId: req.user!.userId,
          amount: delivery.totalFee,
          method,
          status: 'SUCCESS',
          paystackRef: reference,
        },
      });

      await settlePaid(deliveryId);

      return res.json({
        success: true,
        data: {
          payment,
          requiresAction: false,
          reference,
          fake: true,
        },
      });
    }

    // If using saved card with authorization code
    if (savedCardId && method === 'CARD') {
      const savedCard = await prisma.savedCard.findFirst({
        where: { id: savedCardId, userId: req.user!.userId },
      });

      if (!savedCard) throw new AppError('Saved card not found', 404);

      // Charge the authorization
      const chargeResponse = await chargeAuthorization(
        savedCard.authCode,
        user!.email!,
        delivery.totalFee * 100, // Paystack uses kobo
        reference
      );

      const payment = await prisma.payment.upsert({
        where: { deliveryId },
        update: {
          amount: delivery.totalFee,
          method,
          status: chargeResponse.success ? 'SUCCESS' : 'FAILED',
          paystackRef: reference,
          paystackAuthCode: savedCard.authCode,
        },
        create: {
          deliveryId,
          userId: req.user!.userId,
          amount: delivery.totalFee,
          method,
          status: chargeResponse.success ? 'SUCCESS' : 'FAILED',
          paystackRef: reference,
          paystackAuthCode: savedCard.authCode,
        },
      });

      if (chargeResponse.success) await settlePaid(deliveryId);

      return res.json({
        success: chargeResponse.success,
        data: {
          payment,
          requiresAction: false,
        },
      });
    }

    // ─── BANK TRANSFER / OPAY ───────────────────────────
    // Paystack issues a one-time account number for this exact amount; the app
    // shows it and polls /verify (the webhook also completes it if the user
    // leaves). Opay users pay the same way, from their Opay app.
    if (method === 'BANK_TRANSFER' || method === 'OPAY') {
      const charge = await chargeBankTransfer(
        user!.email!,
        delivery.totalFee * 100,
        reference,
        { deliveryId, userId: req.user!.userId },
      );
      const payment = await prisma.payment.upsert({
        where: { deliveryId },
        update: { amount: delivery.totalFee, method, paystackRef: reference, status: 'PENDING' },
        create: { deliveryId, userId: req.user!.userId, amount: delivery.totalFee, method, paystackRef: reference },
      });
      return res.json({
        success: true,
        data: {
          payment,
          requiresAction: true,
          reference,
          transfer: {
            bankName: charge.bank?.name,
            accountNumber: charge.account_number,
            accountName: charge.account_name,
            amount: delivery.totalFee,
            expiresAt: charge.account_expires_at,
          },
        },
      });
    }

    // Initialize new Paystack transaction (hosted checkout). All channels stay
    // enabled: app builds ≤1.1.2 send every payment as CARD, and their users
    // still need transfer/USSD on this page.
    const initResponse = await initializePaystackTransaction(
      user!.email!,
      delivery.totalFee * 100,
      reference,
      { deliveryId, userId: req.user!.userId },
    );

    const payment = await prisma.payment.upsert({
      where: { deliveryId },
      update: {
        amount: delivery.totalFee,
        method,
        paystackRef: reference,
        status: 'PENDING',
      },
      create: {
        deliveryId,
        userId: req.user!.userId,
        amount: delivery.totalFee,
        method,
        paystackRef: reference,
      },
    });

    res.json({
      success: true,
      data: {
        payment,
        requiresAction: true,
        authorizationUrl: initResponse.authorization_url,
        accessCode: initResponse.access_code,
        reference,
      },
    });
  })
);

// ─── VERIFY PAYMENT ─────────────────────────────────────

router.post(
  '/verify',
  validate(verifyPaymentSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { reference } = req.body;

    const payment = await prisma.payment.findUnique({
      where: { paystackRef: reference },
    });

    if (!payment) throw new AppError('Payment not found', 404);
    if (payment.userId !== req.user!.userId) {
      throw new AppError('Not authorized', 403);
    }

    // Already settled (e.g. the webhook confirmed a transfer first): report it
    // without touching the delivery — a rider may already have accepted it.
    if (payment.status === 'SUCCESS') {
      return res.json({
        success: true,
        message: 'Payment verified successfully',
        data: { status: 'SUCCESS', deliveryId: payment.deliveryId },
      });
    }

    // ─── FAKE MODE ──────────────────────────────────────
    if (FAKE_PAYMENTS) {
      await prisma.payment.update({
        where: { id: payment.id },
        data: { status: 'SUCCESS' },
      });
      await settlePaid(payment.deliveryId);
      return res.json({
        success: true,
        message: 'Payment verified successfully (fake mode)',
        data: { status: 'SUCCESS', deliveryId: payment.deliveryId },
      });
    }

    // Verify with Paystack
    const verification = await verifyPaystackTransaction(reference);

    if (verification.status === 'success') {
      // Only the first to see the success moves the order on (the webhook may be doing the same now).
      const first = await prisma.payment.updateMany({
        where: { id: payment.id, status: { in: ['PENDING', 'FAILED'] } },
        data: { status: 'SUCCESS', paystackAuthCode: verification.authorization?.authorization_code },
      });
      if (first.count === 1) await settlePaid(payment.deliveryId);

      // Save card if reusable
      if (verification.authorization?.reusable && verification.authorization?.authorization_code) {
        const auth = verification.authorization;
        const existing = await prisma.savedCard.findFirst({
          where: {
            userId: payment.userId,
            last4: auth.last4,
            brand: auth.brand || auth.card_type,
          },
        });

        if (!existing) {
          await prisma.savedCard.create({
            data: {
              userId: payment.userId,
              last4: auth.last4,
              brand: auth.brand || auth.card_type,
              expMonth: parseInt(auth.exp_month, 10),
              expYear: parseInt(auth.exp_year, 10),
              authCode: auth.authorization_code,
              bank: auth.bank,
            },
          });
        }
      }

      return res.json({
        success: true,
        message: 'Payment verified successfully',
        data: { status: 'SUCCESS', deliveryId: payment.deliveryId },
      });
    }

    // Only terminal Paystack statuses are failures. While the user is still on
    // the checkout ('ongoing'/'pending'/'abandoned'), report PENDING so the
    // app keeps polling instead of showing "declined" mid-payment.
    if (verification.status === 'failed' || verification.status === 'reversed') {
      await prisma.payment.update({
        where: { id: payment.id },
        data: { status: 'FAILED' },
      });
      return res.json({
        success: false,
        message: 'Payment failed',
        data: { status: 'FAILED', deliveryId: payment.deliveryId },
      });
    }

    res.json({
      success: true,
      message: 'Payment not completed yet',
      data: { status: 'PENDING', deliveryId: payment.deliveryId },
    });
  })
);

// ─── GET SAVED CARDS ────────────────────────────────────

router.get(
  '/cards',
  asyncHandler(async (req: Request, res: Response) => {
    const cards = await prisma.savedCard.findMany({
      where: { userId: req.user!.userId },
      select: {
        id: true,
        last4: true,
        brand: true,
        expMonth: true,
        expYear: true,
        isDefault: true,
        bank: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json({ success: true, data: cards });
  })
);

// ─── DELETE SAVED CARD ──────────────────────────────────

router.delete(
  '/cards/:cardId',
  asyncHandler(async (req: Request, res: Response) => {
    const card = await prisma.savedCard.findFirst({
      where: { id: req.params.cardId as string, userId: req.user!.userId },
    });

    if (!card) throw new AppError('Card not found', 404);

    await prisma.savedCard.delete({ where: { id: card.id } });

    res.json({ success: true, message: 'Card removed' });
  })
);

// ─── SET DEFAULT CARD ───────────────────────────────────

router.patch(
  '/cards/:cardId/default',
  asyncHandler(async (req: Request, res: Response) => {
    // Unset all defaults
    await prisma.savedCard.updateMany({
      where: { userId: req.user!.userId },
      data: { isDefault: false },
    });

    const card = await prisma.savedCard.update({
      where: { id: req.params.cardId as string },
      data: { isDefault: true },
    });

    res.json({ success: true, data: card });
  })
);

// ─── PAYSTACK WEBHOOK ───────────────────────────────────
// Note: This route does NOT use authenticate middleware
// It should be mounted separately in the main app

export async function handlePaystackWebhook(req: Request, res: Response) {
  // Paystack signs the exact bytes it sent, so the signature is checked over the raw body.
  // (This route gets the body as a Buffer; hashing a re-serialised copy never matched, which
  // meant every webhook used to be turned away.)
  const raw: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}));
  const expected = crypto.createHmac('sha512', config.paystack.secretKey).update(raw).digest('hex');
  const given = String(req.headers['x-paystack-signature'] || '');
  const genuine =
    !!config.paystack.secretKey && given.length === expected.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
  if (!genuine) {
    return res.status(401).send('Invalid signature');
  }

  let event: any;
  try {
    event = JSON.parse(raw.toString('utf8'));
  } catch {
    return res.status(400).send('Invalid body');
  }

  // A rider's withdrawal reached its end: paid, failed, or sent back by the bank.
  if (event?.event === 'transfer.success' || event?.event === 'transfer.failed' || event?.event === 'transfer.reversed') {
    const reference = event.data?.reference;
    try {
      if (typeof reference === 'string' && reference) {
        const status = event.event === 'transfer.success' ? 'success' : event.event === 'transfer.reversed' ? 'reversed' : 'failed';
        await applyTransferStatus(reference, status, event.data?.gateway_response || event.data?.reason || null);
      }
    } catch (e) {
      // Paystack sends the message again after a failure, and the checker asks Paystack anyway.
      console.error('[webhook] could not apply', event.event, reference, '-', (e as Error).message);
      return res.sendStatus(500);
    }
    return res.sendStatus(200);
  }

  if (event?.event === 'charge.success' && event.data?.reference) {
    const reference = String(event.data.reference);
    try {
      const payment = await prisma.payment.findUnique({ where: { paystackRef: reference } });
      if (payment) {
        // Only a payment that is still waiting is moved on, and only once. A repeat of this message, or
        // one that arrives after the app confirmed the payment or after a refund, changes nothing.
        const confirmed = await prisma.payment.updateMany({ where: { id: payment.id, status: 'PENDING' }, data: { status: 'SUCCESS' } });
        // Paid orders go on from here exactly as after the app's own check. Transfers often confirm
        // here after the customer has closed the app. Money for an order that is no longer waiting
        // for it (cancelled, say) is reported to the admins; a person decides about the refund.
        if (confirmed.count === 1) await settlePaid(payment.deliveryId);
      } else if (isTopUpRef(reference)) {
        // Not a delivery payment: a wallet top-up. Credited once only. (Only top-up references are
        // looked up, so other messages never touch the wallet tables.)
        await creditTopUp(reference, typeof event.data.amount === 'number' ? event.data.amount / 100 : undefined);
      }
    } catch (e) {
      // Paystack sends the message again after a failure.
      console.error('[webhook] could not apply charge.success', reference, '-', (e as Error).message);
      return res.sendStatus(500);
    }
  }

  res.sendStatus(200);
}

export default router;
