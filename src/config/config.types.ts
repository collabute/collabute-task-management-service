import { loadEnv } from './env';
import { z } from 'zod';
loadEnv();

// URL validator that handles both URL strings and protocol-relative URLs
const urlString = () =>
  z
    .string()
    .transform((url: string) => {
      if (url.startsWith('//')) return `https:${url}`;
      return url;
    })
    .pipe(z.string().url());

const optionalUrlString = () =>
  z
    .string()
    .optional()
    .transform((url: string | undefined) => {
      if (!url) return undefined;
      if (url.startsWith('//')) return `https:${url}`;
      return url;
    })
    .pipe(z.string().url().optional());

export const envSchema = z
  .object({
    // Server
    PORT: z.coerce.number().default(3004),
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),

    // Database
    DATABASE_URL: urlString(),

    // Redis
    REDIS_URL: urlString(),

    // Token Encryption
    ENCRYPTION_KEY: z.string().min(32),

    // Linear OAuth
    LINEAR_CLIENT_ID: z.string().optional(),
    LINEAR_CLIENT_SECRET: z.string().optional(),

    // URLs
    APP_URL: optionalUrlString().default('http://localhost:3004'),
    FRONTEND_URL: optionalUrlString().default('http://localhost:3001'),
    API_GATEWAY_URL: optionalUrlString(),
    MEETING_SERVICE_URL: optionalUrlString(),

    // Internal Service Authentication
    INTERNAL_SERVICE_KEY: z.string().min(32).optional(),
    POSTHOG_PROJECT_API_KEY: z.string().optional(),
    POSTHOG_HOST: optionalUrlString(),

    // Vercel AI Gateway (all text-generation access)
    AI_GATEWAY_API_KEY: z.string().min(1).optional(),

    // AI model override — set DEFAULT_MODEL to switch all LLM calls at once
    DEFAULT_MODEL: z.string().optional(),

    // CORS
    CORS_ORIGINS: z.string().optional(),

    // Inngest
    INNGEST_EVENT_KEY: z.string().optional(),
    INNGEST_SIGNING_KEY: z.string().optional(),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'production' && !env.INTERNAL_SERVICE_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['INTERNAL_SERVICE_KEY'],
        message: 'INTERNAL_SERVICE_KEY is required in production',
      });
    }
  });

export type EnvConfig = z.infer<typeof envSchema>;

export const validateEnv = () => {
  const parsed = envSchema.safeParse(process.env);

  if (!parsed.success) {
    console.error('Environment validation failed:');
    console.error(parsed.error.format());
    throw new Error('Invalid environment variables');
  }

  return parsed.data;
};

export const loadConfig = (): EnvConfig => {
  return validateEnv();
};
