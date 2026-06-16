import { loadEnv } from '../config/env';
loadEnv();

export const DEFAULT_MODEL = process.env.DEFAULT_MODEL ?? 'openai/gpt-5.4-mini';
