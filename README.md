# chat-api

Backend of a multi-tenant, real-time omnichannel chat platform. It receives and sends WhatsApp and Telegram messages and delivers everything to web and mobile clients over WebSocket.

Part of the [chat-omnichannel](https://github.com/SoaresAriel88/chat-omnichannel) project.

![NestJS](https://img.shields.io/badge/NestJS-E0234E?style=flat&logo=nestjs&logoColor=white)
![Prisma](https://img.shields.io/badge/Prisma-2D3748?style=flat&logo=prisma&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-336791?style=flat&logo=postgresql&logoColor=white)
![Redis](https://img.shields.io/badge/Redis-DC382D?style=flat&logo=redis&logoColor=white)
![Socket.IO](https://img.shields.io/badge/Socket.IO-010101?style=flat&logo=socketdotio&logoColor=white)

## Features

- **Multi-tenant:** `tenantId` is required on the main models (User, Contact, Channel, Conversation, Message and others), with composite unique keys such as `[id, tenantId]`. The JWT carries the tenant.
- **WhatsApp** (`@whiskeysockets/baileys`): QR code login, send text and attachments, reactions, edit, delete, groups and quick-reply buttons.
- **Telegram** (`teleproto`): QR code login with a string session, with the same set of provider methods.
- **Real-time:** Socket.IO gateway with 10 incoming events (`create_room`, `join_room`, `leave_room`, `send_message`, `send_reaction`, `delete_message`, `edit_message`, `send_external_message`, `typing_start`, `typing_stop`).
- **Attachments:** upload endpoint with a 10 MB limit and MIME type filter; audio and video conversion with FFmpeg.
- **Push notifications:** Firebase Cloud Messaging for participants who are offline.
- **Authentication:** bcrypt passwords, JWT (7 days) with `tenantId` and `tokenVersion`, account lockout for 15 minutes after repeated failed logins (tracked in Redis), blacklist and session revocation.
- **Password reset and email verification:** OTP stored in Redis (10 minutes), protected by a dedicated guard.
- **Queued emails:** BullMQ processor with three jobs (verification OTP, reset OTP, reset confirmation), sent with nodemailer.
- **Roles and permissions:** role and permission modules with a `PermissionGuard`.
- **47 HTTP endpoints** across auth, blacklist, channels, conversations, notification, permission, role, tenants and users.

## Tech stack

NestJS 11, TypeScript, Prisma 7, PostgreSQL, Redis (ioredis), BullMQ, Socket.IO, Baileys, teleproto, firebase-admin, nodemailer, passport-jwt, bcrypt, FFmpeg.

## Getting started

### Requirements

- Node.js
- PostgreSQL
- Redis
- FFmpeg (for audio and video conversion)

### Setup

```bash
npm install
cp .env.example .env      # fill in your own values
npx prisma generate       # the generated client is not committed
npx prisma migrate deploy
npm run seed:admin
npm run start:dev
```

The API listens on the port set in `PORT`, or 3000 by default.

### Environment variables

See `.env.example`. The main groups are: `DATABASE_URL`, `JWT_SECRET`, `REDIS_*`, `MAIL_*`, `FIREBASE_*`, `TELEGRAM_API_ID`, `TELEGRAM_API_HASH` and `FFMPEG_PATH`.

## Testing

Regression tests for message handling and media (22 tests):

```bash
npx jest --config test/jest-message-regressions.json
```

Note: the default `npm test` setup does not handle the ESM-only Baileys package yet, so most of the generated "should be defined" specs fail to load. Use the config above until that is fixed.

## Known limitations

- The Instagram provider is a skeleton, and the AI module is disabled.
- Baileys is pinned to a release candidate (`7.0.0-rc14`) and is an unofficial WhatsApp library.
- Redis connection settings for BullMQ are set directly in `app.module.ts`.
- Provider tests against live WhatsApp and Telegram accounts are not included.

## Repository history

This repository is a clean snapshot of the project. The original development history was not published.

## Author

Ariel Soares Lobo · [LinkedIn](https://linkedin.com/in/ariel-soares772) · [GitHub](https://github.com/SoaresAriel88)
