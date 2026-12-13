import { randomBytes, randomUUID } from 'node:crypto';
import type { Engine } from '../../src/engine.js';
import type { UserProfile } from '../../src/model.js';
import { selectionCredential } from '../../src/preparation-identity.js';
import type { PreparationManager } from '../../src/preparations.js';
import type { UserManager } from '../../src/users.js';

/** Engine-only tests stub sign-in, but use the same seat and session checks as the app. */
export function listeners(engine: Engine) {
  const users = new Map<string, UserProfile>();
  const attach = (target: Engine) => target.attachUsers(token => users.get(token));
  attach(engine);
  return {
    attach,
    async join(nickname: string) {
      const token = randomUUID(); const id = randomUUID();
      users.set(token, { id, nickname, pinRequired: false });
      await engine.joinUser(id, token);
      return token;
    },
  };
}

/** HTTP fixtures need a real, remembered user as well as a listening-order seat. */
export async function registerListener(engine: Engine, users: UserManager, nickname: string) {
  const { user, token } = await users.register(nickname, '1234');
  await engine.joinUser(user.id, token);
  return token;
}

export function createPlaylist(manager: PreparationManager) {
  const ownerId = randomUUID();
  return manager.bindParticipant(ownerId, selectionCredential(ownerId, randomBytes(32).toString('base64url')), true);
}
