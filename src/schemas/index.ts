import { z } from 'zod';
import { VEHICLES } from '../lib/pricing';

// ─── AUTH ───────────────────────────────────────────────

export const registerEmailSchema = z.object({
  email: z.string().email('Invalid email address'),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  firstName: z.string().min(1, 'First name is required'),
  lastName: z.string().optional(),
  phone: z.string().optional(),
  referralCode: z.string().optional(),
  role: z.enum(['CUSTOMER', 'RIDER']).optional(),
});

export const registerPhoneSchema = z.object({
  phone: z.string().min(10, 'Invalid phone number').max(15),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  referralCode: z.string().optional(),
  role: z.enum(['CUSTOMER', 'RIDER']).optional(),
});

export const registerGoogleSchema = z.object({
  // The email is taken from the verified Google token, never from the client.
  idToken: z.string().min(20, 'Google sign-in failed'),
  email: z.string().email().optional(),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  avatarUrl: z.string().url().optional(),
  googleId: z.string().optional(),
});

export const loginEmailSchema = z.object({
  email: z.string().email('Invalid email address'),
  password: z.string().min(1, 'Password is required'),
});

export const loginPhoneSchema = z.object({
  phone: z.string().min(10, 'Invalid phone number'),
});

export const verifyOTPSchema = z.object({
  identifier: z.string().min(1, 'Email or phone is required'),
  code: z.string().length(6, 'OTP must be 6 digits'),
});

export const forgotPasswordSchema = z.object({
  email: z.string().email('Invalid email address'),
});

export const resetPasswordSchema = z.object({
  identifier: z.string().min(1),
  code: z.string().length(6),
  newPassword: z.string().min(8, 'Password must be at least 8 characters'),
});

/** The code alone, before the new password is asked for. */
export const resetCodeSchema = z.object({
  identifier: z.string().min(1),
  code: z.string().length(6),
});

export const refreshTokenSchema = z.object({
  refreshToken: z.string().min(1, 'Refresh token is required'),
});

// ─── USER PROFILE ───────────────────────────────────────

export const updateProfileSchema = z.object({
  firstName: z.string().min(1).optional(),
  lastName: z.string().min(1).optional(),
  phone: z.string().min(10).max(15).optional(),
  email: z.string().email().optional(),
});

/** Adding or changing the account's email: ask for a code, then confirm it (and a first password). */
export const emailStartSchema = z.object({
  email: z.string().trim().email('Invalid email address'),
});

export const emailConfirmSchema = z.object({
  email: z.string().trim().email('Invalid email address'),
  code: z.string().length(6),
  password: z.string().min(8, 'Password must be at least 8 characters').optional(),
});

export const updateSettingsSchema = z.object({
  pushNotifications: z.boolean().optional(),
  emailNotifications: z.boolean().optional(),
  smsNotifications: z.boolean().optional(),
  biometricLogin: z.boolean().optional(),
  language: z.string().optional(),
  darkMode: z.boolean().optional(),
});

// ─── DELIVERY ───────────────────────────────────────────

const weightKgSchema = z.number().int().min(1).max(1_000_000).optional();

export const createDeliverySchema = z.object({
  pickupAddress: z.string().min(1, 'Pickup address is required'),
  pickupLat: z.number(),
  pickupLng: z.number(),
  pickupContactName: z.string().optional(),
  pickupContactPhone: z.string().optional(),
  pickupAltPhone: z.string().max(20).optional(),
  pickupNote: z.string().optional(),

  dropoffAddress: z.string().min(1, 'Dropoff address is required'),
  dropoffLat: z.number(),
  dropoffLng: z.number(),
  dropoffContactName: z.string().optional(),
  dropoffContactPhone: z.string().optional(),
  dropoffAltPhone: z.string().max(20).optional(),
  dropoffNote: z.string().optional(),

  packageName: z.string().min(1, 'Package name is required'),
  packageDescription: z.string().optional(),
  packageImageUrl: z.string().optional(),
  riderType: z.enum(VEHICLES).default('BIKE'),
  // What the customer says the package weighs, at most. Part of the price, and a vehicle that cannot
  // carry it is refused (lib/pricing.ts). Older apps do not ask.
  weightKg: weightKgSchema,
  specialInstructions: z.string().optional(),
  // "Fragile" ticked on the package step: the rider is warned to handle it with care.
  isFragile: z.boolean().optional(),

  couponCode: z.string().optional(),
  // The delivery fee on the customer's screen when they confirmed (before any promotion). If the
  // order would now cost more, it is refused and the app shows the new price. Older apps do not send it.
  quotedFee: z.number().nonnegative().optional(),

  // Sent by app 1.1.16 and later: "look for a rider first, I pay once one has accepted".
  // The server decides (PAY_AFTER_RIDER); the order it returns says which way it went.
  payAfterRider: z.boolean().optional(),
  // How the customer means to pay, when they have already chosen. Can still be changed at payment.
  // WALLET is the coupon balance (its name in every app version); WALLET_BALANCE is money paid in.
  paymentMethod: z.enum(['CARD', 'BANK_TRANSFER', 'OPAY', 'WALLET', 'WALLET_BALANCE']).optional(),
  // "Pay after delivery": the customer pays the rider directly, by cash or transfer. Refused while
  // that is switched off (PAY_RIDER). Left out, the order is paid for in the app as before.
  payTiming: z.enum(['AFTER_DELIVERY']).optional(),
  // On such an order, who hands the money to the rider. Naming the recipient needs `payerAgreed`:
  // the sender accepts that the fee is charged to their own account if the recipient does not pay.
  payer: z.enum(['SENDER', 'RECIPIENT']).optional(),
  payerAgreed: z.boolean().optional(),
});

// "Report Pricing Issue" on an order: the rider wants more than the confirmed fee.
export const pricingIssueSchema = z.object({
  reason: z.enum(['ASKED_MORE', 'REFUSED_FARE']),
  comment: z.string().trim().max(600).optional(),
});

export const reportPersonSchema = z.object({
  reason: z.enum(['ABUSE', 'THREAT', 'SCAM', 'OTHER']),
  comment: z.string().trim().max(600).optional(),
  block: z.boolean().optional(),
});

export const rateDeliverySchema = z.object({
  score: z.number().int().min(1).max(5),
  comment: z.string().optional(),
});

// ─── PAYMENT ────────────────────────────────────────────

export const initPaymentSchema = z.object({
  deliveryId: z.string().uuid(),
  method: z.enum(['CARD', 'BANK_TRANSFER', 'OPAY', 'WALLET', 'WALLET_BALANCE']).default('CARD'),
  savedCardId: z.string().uuid().optional(),
  // "Save card for future": keep the card this payment is made with (lib/savedCards.ts).
  saveCard: z.boolean().optional(),
  // Naira of coupon balance to put towards this payment; the rest is paid by `method`
  // (lib/couponPart.ts). Left out or 0: nothing is taken from the coupon balance.
  couponAmount: z.number().min(0).max(10_000_000).optional(),
});

export const verifyPaymentSchema = z.object({
  reference: z.string().min(1, 'Payment reference is required'),
});

// ─── CUSTOMER WALLET ────────────────────────────────────

export const walletTopUpSchema = z.object({
  // Whole naira. The least and the most are checked against the server's settings.
  amount: z.number({ invalid_type_error: 'Enter an amount' }).int('Enter a whole amount in naira').positive('Enter an amount'),
  method: z.enum(['CARD', 'BANK_TRANSFER', 'OPAY', 'USSD']),
});

export const walletVerifySchema = z.object({
  reference: z.string().min(1, 'Reference is required'),
});

// How a rider is paid: by customers directly (commission from the wallet), or by the company.
export const riderOptionSchema = z.object({
  option: z.enum(['PAY_AS_YOU_GO', 'DAILY_PAYMENT']),
});

export const walletDefaultPaymentSchema = z.object({
  timing: z.enum(['AFTER_DELIVERY', 'BEFORE_DELIVERY']),
  method: z.enum(['WALLET_BALANCE', 'CARD', 'BANK_TRANSFER', 'OPAY', 'COUPON']).optional(),
});

// ─── LOCATION ───────────────────────────────────────────

export const savedLocationSchema = z.object({
  label: z.string().min(1, 'Label is required'),
  address: z.string().min(1, 'Address is required'),
  landmark: z.string().optional(),
  lat: z.number(),
  lng: z.number(),
  isDefault: z.boolean().optional(),
});

export const updateLocationSchema = savedLocationSchema.partial();

// ─── SUPPORT ────────────────────────────────────────────

export const createChatSchema = z.object({
  subject: z.string().min(1, 'Subject is required'),
  message: z.string().min(1, 'Message is required'),
});

export const sendMessageSchema = z.object({
  content: z.string().min(1, 'Message content is required'),
});

// ─── COUPON ─────────────────────────────────────────────

export const applyCouponSchema = z.object({
  code: z.string().min(1, 'Coupon code is required'),
  orderAmount: z.number().positive(),
});

// ─── REFERRAL ───────────────────────────────────────────

export const applyReferralSchema = z.object({
  code: z.string().min(1, 'Referral code is required'),
});

// ─── CALCULATE FEE ──────────────────────────────────────

export const calculateFeeSchema = z.object({
  pickupLat: z.number(),
  pickupLng: z.number(),
  dropoffLat: z.number(),
  dropoffLng: z.number(),
  riderType: z.enum(VEHICLES).default('BIKE'),
  weightKg: weightKgSchema,
  // Sent when the customer has chosen to pay the rider by hand: promotions that lower the price
  // only apply to orders paid in the app, so the quote leaves them out.
  payTiming: z.enum(['AFTER_DELIVERY', 'BEFORE_DELIVERY']).optional(),
});

// ─── RIDER VERIFICATION (KYC) ───────────────────────────

export const submitVerificationSchema = z.object({
  // Personal details
  fullName: z.string().min(3, 'Full name is required'),
  dateOfBirth: z.string().min(1, 'Date of birth is required'),
  homeAddress: z.string().optional(),
  phone: z.string().optional(),
  // Government ID
  idType: z.string().min(1, 'ID type is required'),
  idFrontUrl: z.string().min(1, 'A front-of-ID image is required'),
  idBackUrl: z.string().optional(),
  // Selfie
  selfieUrl: z.string().min(1, 'A selfie is required'),
  // Rider permit
  permitType: z.string().min(1, 'Permit type is required'),
  permitNumber: z.string().min(1, 'Permit number is required'),
  permitExpiry: z.string().min(1, 'Permit expiry is required'),
  permitUrl: z.string().min(1, 'A permit image is required'),
  // Vehicle
  plateNumber: z.string().min(1, 'Plate number is required'),
  vehicleColor: z.string().optional(),
  vehiclePhotoUrl: z.string().optional(),
  // What the phone read from the photos (app 1.1.9+), for the document check.
  photoReadings: z
    .object({
      text: z
        .object({
          idFront: z.string().max(8000),
          idBack: z.string().max(8000),
          permit: z.string().max(8000),
          selfie: z.string().max(8000),
          vehicle: z.string().max(8000),
        })
        .partial(),
      selfieFaces: z.number().int().min(0).max(100).optional(),
    })
    .optional(),
});

/** A customer's NIN as typed (spaces and dashes are dropped on the server before it is checked). */
export const identitySubmitSchema = z.object({
  nin: z.string().trim().min(1).max(40),
});

export const reviewVerificationSchema = z.object({
  decision: z.enum(['approve', 'reject']),
  reason: z.string().optional(),
});

/** A rider's position as the app reports it. `accuracy` is the phone's own estimate, in metres. */
export const riderLocationSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  accuracy: z.number().finite().min(0).nullish(),
});

export const rateCustomerSchema = z.object({
  score: z.number().int().min(1).max(5),
  comment: z.string().optional(),
});

export const payoutAccountSchema = z.object({
  accountNumber: z.string().regex(/^\d{10}$/, 'Account number must be 10 digits'),
  bankCode: z.string().min(1, 'Bank is required'),
  bankName: z.string().min(1, 'Bank is required'),
  accountName: z.string().min(1, 'Account name is required'),
});
