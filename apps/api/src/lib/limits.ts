import type { Request } from 'express';
import { rateLimit } from 'express-rate-limit';
import { config } from '../config.js';

/**
 * Per-user limits on the two expensive actions. Each upload and each question
 * costs embedding/LLM calls, so without a cap one account (or a stolen token)
 * could run up the provider bill or crowd out everyone else in the shared
 * ingestion queue. Keyed by user, not IP: the route already requires auth, and
 * many users can share one office IP. Counts are per API process (in memory);
 * with several instances, move the store to Postgres/Redis.
 */
const perUser = (limit: number, what: string) =>
  rateLimit({
    windowMs: 60 * 60 * 1000,
    limit,
    keyGenerator: (req: Request) => req.userId ?? 'anonymous',
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: `You've reached the limit of ${limit} ${what} per hour. Please try again later.` },
  });

export const uploadLimiter = perUser(config.UPLOADS_PER_HOUR, 'uploads');
export const questionLimiter = perUser(config.QUESTIONS_PER_HOUR, 'questions');
