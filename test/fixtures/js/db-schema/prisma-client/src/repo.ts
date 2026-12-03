import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

export const byEmail = (email: string) =>
  prisma.user.findUnique({ where: { email }, select: { id: true, createdAt: true } });

export const latest = () =>
  prisma.post.findMany({ where: { authorId: 1 }, orderBy: { title: 'asc' }, include: { author: true } });

export const signUp = (email: string, name: string) =>
  prisma.user.create({ data: { email, name } });

export const rename = (id: number, name: string) =>
  prisma.user.update({ where: { id }, data: { name } });

export const upsertProfile = () =>
  prisma.userProfile.upsert({ where: { id: 1 }, create: { id: 1, bio: 'x' }, update: { bio: 'y' } });

export const purge = (tx: PrismaClient) => tx.post.deleteMany({});

export const notPrisma = (cache: any) => [cache.user.findMany(), cache.nothing.findMany(), prisma.user.somethingElse()];
