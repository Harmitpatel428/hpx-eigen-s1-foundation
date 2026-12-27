import type { Server } from 'http';

/**
 * The proxy in front (Render) keeps connections open and uses them again. Node closes an idle one after 5 seconds,
 * and a request that sets out at that moment is lost: the visitor sees an error for no reason. Two minutes is
 * longer than a proxy keeps an idle connection, so the proxy is always the one that closes it.
 */
export const keepOpen = (server: Server): Server => Object.assign(server, { keepAliveTimeout: 120_000 });
