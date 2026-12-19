// The tRPC server's error class.
export {TRPCError} from '@trpc/server';

export const isTRPCError = value => value instanceof Error && value.name === 'TRPCError';
