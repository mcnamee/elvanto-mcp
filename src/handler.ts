import { handle } from 'hono/aws-lambda';
import { buildApp } from './app.js';
import { DynamoOAuthStore } from './oauth/store.js';

const app = buildApp(new DynamoOAuthStore());

export const handler = handle(app);
