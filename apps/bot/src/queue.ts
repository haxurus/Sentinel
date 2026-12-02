import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { config } from './config.js';

// Without a timeout, commands wait forever while Redis is down and recordEvent never
// reaches the database. Not for the Worker connection: its blocking reads must wait.
export const queueConnection = new Redis(config.redisUrl, { maxRetriesPerRequest: null, commandTimeout: 5_000 });
export const logQueue = new Queue('discord-log-dispatch', { connection: queueConnection });
