import dotenv from 'dotenv';
dotenv.config();

export const config = {
  env: process.env.NODE_ENV || 'development',
  port: parseInt(process.env.PORT || '3000', 10),

  db: {
    url: process.env.DATABASE_URL!,
  },

  jwt: {
    secret: process.env.JWT_SECRET || 'dev-secret',
    refreshSecret: process.env.JWT_REFRESH_SECRET || 'dev-refresh-secret',
    expiresIn: process.env.JWT_EXPIRES_IN || '15m',
    refreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '7d',
  },

  otp: {
    expiryMinutes: parseInt(process.env.OTP_EXPIRY_MINUTES || '10', 10),
  },

  paystack: {
    secretKey: process.env.PAYSTACK_SECRET_KEY || '',
    publicKey: process.env.PAYSTACK_PUBLIC_KEY || '',
  },

  google: {
    mapsApiKey: process.env.GOOGLE_MAPS_API_KEY || '',
  },

  cloudinary: {
    cloudName: process.env.CLOUDINARY_CLOUD_NAME || '',
    apiKey: process.env.CLOUDINARY_API_KEY || '',
    apiSecret: process.env.CLOUDINARY_API_SECRET || '',
    folder: process.env.CLOUDINARY_FOLDER || 'tunnel-express',
    get enabled() {
      return Boolean(this.cloudName && this.apiKey && this.apiSecret);
    },
  },

  pricing: {
    baseFee: parseFloat(process.env.BASE_FEE_NGN || '500'),
    perKmFee: parseFloat(process.env.PER_KM_FEE_NGN || '100'),
    surgeMultiplier: parseFloat(process.env.SURGE_MULTIPLIER || '1.0'),
  },

  cors: {
    origin: process.env.FRONTEND_URL || 'http://localhost:8081',
  },

  termii: {
    apiKey: process.env.TERMII_API_KEY || '',
    senderId: process.env.TERMII_SENDER_ID || 'TunnelXpr',
  },

  // Rider document checker. Without a key only the basic checks run
  // (dates, duplicates, files); with one, the photos themselves are read.
  documentCheck: {
    apiKey: process.env.ANTHROPIC_API_KEY || '',
    model: process.env.DOCUMENT_CHECK_MODEL || 'claude-opus-5-5',
  },

  smtp: {
    host: process.env.SMTP_HOST || '',
    port: parseInt(process.env.SMTP_PORT || '587', 10),
    secure: process.env.SMTP_SECURE === 'true',
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.SMTP_FROM || 'Tunnel Express <no-reply@tunnel-xpress.com>',
  },
};
