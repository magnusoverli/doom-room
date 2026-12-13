/** Display names are unique among current users, ignoring case and spacing: "Alex", "alex" and " ALEX " are one
 * name. Shared by the server, which refuses a taken name, and the join page, which offers the existing user. */
export function displayNameKey(name: string) {
  return name.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

export const sameDisplayName = (a: string, b: string) => displayNameKey(a) === displayNameKey(b);
