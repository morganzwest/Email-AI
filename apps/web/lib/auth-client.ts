'use client';
/** Better Auth React client. The browser never holds a Graph token. */
import { createAuthClient } from 'better-auth/react';

export const authClient = createAuthClient();
export const { signIn, signOut, useSession } = authClient;
