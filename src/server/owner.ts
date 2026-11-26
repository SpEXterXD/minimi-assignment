/**
 * Stable local owner persisted on the server. This is a single-user local
 * application, not a production authentication system: the owner ID is never
 * taken from request input. Every retrieval and deletion is scoped by it.
 */
export const LOCAL_OWNER_ID = 'local-user';
