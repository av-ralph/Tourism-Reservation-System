import type { INestApplication } from '@nestjs/common';

export function configureCors(app: INestApplication) {
  const configured = process.env.CORS_ORIGINS || 'https://hmreservation.vercel.app,https://hmreservation.netlify.app';
  const origins = configured.split(',').map(origin => origin.trim()).filter(Boolean);
  if (!process.env.VERCEL) origins.push('http://127.0.0.1:5174', 'http://localhost:5174');
  app.enableCors({
    origin: origins,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-User-Session', 'If-None-Match'],
    // Lets staff portals skip unchanged record downloads with If-None-Match.
    exposedHeaders: ['ETag'],
    credentials: false,
    maxAge: 600,
  });
}
