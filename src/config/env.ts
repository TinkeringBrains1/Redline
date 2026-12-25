import 'dotenv/config';
import { z } from 'zod';

const boolFromEnv = (defaultVal: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v === '') return defaultVal;
      return v.toLowerCase() === 'true' || v === '1';
    });

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  PROCESS_ROLE: z.enum(['all', 'api', 'worker', 'relay']).default('all'),

  DATABASE_URL: z
    .string()
    .min(1)
    .default('postgres://tomato:tomato@localhost:5432/tomato_live'),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),

  JWT_SECRET: z
    .string()
    .min(16, 'JWT_SECRET must be at least 16 characters')
    .default('dev_jwt_secret_change_in_production_min_32_chars'),
  JWT_EXPIRES_IN: z.string().default('24h'),
  TRACKING_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(900),

  PAYMENT_WEBHOOK_SECRET: z.string().min(1).default('whsec_aiopen_r2_test'),
  PAYMENT_WEBHOOK_MAX_AGE_SECONDS: z.coerce.number().int().positive().default(300),

  ENABLE_EVAL_HOOKS: boolFromEnv(true),

  OFFER_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  RIDER_HEARTBEAT_TTL_SECONDS: z.coerce.number().int().positive().default(60),
  DISPATCH_INITIAL_RADIUS_KM: z.coerce.number().positive().default(5),
  DISPATCH_MAX_RADIUS_KM: z.coerce.number().positive().default(15),
  DISPATCH_MAX_ATTEMPTS: z.coerce.number().int().positive().default(10),

  // AI Support: Gemini API only
  GEMINI_API_KEY: z.string().optional().default(''),
  GEMINI_MODEL: z.string().default('gemini-2.0-flash'),

  // Feature-gated bonuses (disabled until core passes)
  ENABLE_BATCHING: boolFromEnv(false),
  ENABLE_SURGE: boolFromEnv(false),
  ENABLE_RATE_LIMITING: boolFromEnv(false),
});

export type AppEnv = z.infer<typeof envSchema>;

let cachedEnv: AppEnv | null = null;

export function loadEnv(overrides: Record<string, string | undefined> = {}): AppEnv {
  const parsed = envSchema.safeParse({ ...process.env, ...overrides });
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  return parsed.data;
}

export function getEnv(): AppEnv {
  if (!cachedEnv) {
    cachedEnv = loadEnv();
  }
  return cachedEnv;
}
