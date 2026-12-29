import { ConnectError } from '@connectrpc/connect';

/** The server's own message, without the "[code]" prefix ConnectError adds. */
export const errorText = (err: unknown, fallback: string): string => {
  if (err instanceof ConnectError) return err.rawMessage || fallback;
  return err instanceof Error && err.message ? err.message : fallback;
};
