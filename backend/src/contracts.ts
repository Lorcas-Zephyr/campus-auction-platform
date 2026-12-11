import { z } from 'zod';

export interface ApiResponse<T> { code: string; message: string; data: T|null; requestId: string }
export type OrderView = ReturnType<typeof import('./orders.js').orderView>;

export const roles = ['BUYER','SELLER','ADMIN'] as const;
export const orderStates = ['WAITING_PAYMENT','PAID_ESCROW','SHIPPED','COMPLETED','EXPIRED_REFUNDED','CANCELLED_REFUNDED','DISPUTED','RESOLVED'] as const;
export const productStates = ['DRAFT','PENDING_REVIEW','ON_SALE','ENDED','REJECTED'] as const;
export const paymentModes = ['ESCROW_CONFIRM','IMMEDIATE_PAYMENT'] as const;
export const idSchema = z.uuid();
export const credentialsSchema = z.strictObject({login:z.string().trim().min(3).max(80),password:z.string().min(8).max(128)});
export const registerSchema = credentialsSchema.extend({displayName:z.string().trim().min(1).max(80),role:z.enum(['BUYER','SELLER'])});
export const createOrderSchema = z.strictObject({productId:idSchema});
export const rechargeSchema = z.strictObject({amountCents:z.number().int().min(100).max(1_000_000)});
export const clockSchema = z.strictObject({now:z.iso.datetime({offset:true})});
export const pageSchema = z.strictObject({limit:z.coerce.number().int().min(1).max(100).default(20),offset:z.coerce.number().int().min(0).max(100000).default(0)});
