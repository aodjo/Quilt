import 'express';
import 'express-session';

declare global {
  namespace Express {
    interface Request {
      user?: {
        id: string;
        username: string;
        passwordHash?: string;
        mustChangePassword?: boolean;
        name?: string;
        profileImage?: string;
        createdAt?: number;
        updatedAt?: number;
      };
      userId?: string;
      locale?: 'ko' | 'en';
      t?: (key: string, params?: Record<string, string | number>) => string;
    }
  }
}
declare module 'express-session' {
  interface SessionData {
    user?: { id: string; username?: string };
    userId: string;
    locale?: 'ko' | 'en';
  }
}
